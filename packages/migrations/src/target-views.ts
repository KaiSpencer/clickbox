import * as Effect from "effect/Effect";
import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import {
  exact,
  isView,
  outdatedColumn,
  returnedColumns,
  type Snapshot,
} from "./catalog.ts";
import { fault, readsOf } from "./changes.ts";
import { definedViews, ordinaryParts, sameViewQuery } from "./definition.ts";
import { declarations } from "./facts.ts";
import { batchKey } from "./model.ts";
import { inspectSchema, type Replay } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";
import { quoteIdentifier, quoteString } from "./view-writes.ts";

type Columns = Snapshot[number]["columns"];
type View = Pick<Snapshot[number], "name" | "sql">;
// What a query will find under a name that is not on the target yet, or not like
// this. A wildcard does not return the hidden columns.
type Later = {
  readonly columns: Columns;
  readonly hidden: ReadonlySet<unknown>;
};
type Names = ReadonlyMap<string, Later | undefined>;

// The views that keep their columns although something that they read gets new
// ones, each with the path of the last statement that does that. A run can stop after
// that statement, so this looks at the whole history.
const keptReaders = Effect.fn("Schema.keptReaders")(function* (
  steps: MigrationSteps,
  // The paths of the statements that give a column another type.
  retyped: ReadonlySet<string>,
) {
  const views = new Map<string, ReadonlySet<string>>();
  const kept = new Map<string, string>();
  for (const step of steps) {
    if (step.kind === "dropView") {
      views.delete(step.target);
      kept.delete(step.target);
    }
    // What a view finds under a name can be something else from here on. Both
    // tables of an EXCHANGE TABLES have the same columns if a view reads one.
    const changed =
      step.kind === "renameTable"
        ? step.to
        : step.kind === "ordinaryView" ||
            step.kind === "create" ||
            retyped.has(step.path)
          ? step.target
          : undefined;
    if (changed === undefined) continue;
    for (const [name, tables] of views)
      if (tables.has(changed)) kept.set(name, step.path);
    if (step.kind !== "ordinaryView") continue;
    const { tables } = yield* readsOf({ name: step.target, sql: step.sql });
    views.set(step.target, tables);
    kept.delete(step.target);
  }
  return kept;
});

// Asks the target which types a query will return. A WITH clause stands in for
// what is not there yet. Nothing is created and no row is read. Undefined means
// that the target cannot tell.
const returns = Effect.fn("Schema.returns")(function* (
  view: View,
  later: Names,
) {
  const db = yield* Database;
  const parts = yield* ordinaryParts(view.sql);
  if (!parts) return undefined;
  const found: (readonly [string, Later])[] = [];
  const reads = yield* readsOf(view);
  for (const name of reads.tables) {
    if (!later.has(name)) continue;
    const source = later.get(name);
    if (!source) return undefined;
    found.push([name, source]);
  }
  // The query can switch off what the stand-ins need, for itself.
  if (
    found.length &&
    /\b(enable_global_with_statement|compatibility)\b/i.test(parts.select)
  )
    return undefined;
  const ask = (withHidden: boolean) => {
    const standIns = found.map(([name, { columns, hidden }]) => {
      // materialize() because a function can return another type for a constant.
      const values = columns
        .filter(([column]) => withHidden || !hidden.has(column))
        .map(
          ([column, type]) =>
            `materialize(defaultValueOfTypeName(${quoteString(type)})) AS ${quoteIdentifier(column)}`,
        );
      return `${quoteIdentifier(name)} AS (SELECT ${values.join(", ")})`;
    });
    return returnedColumns(
      db,
      standIns.length
        ? // Without this setting, a nested query would read the old objects.
          `WITH ${standIns.join(", ")} SELECT * FROM (${parts.select}\n) SETTINGS enable_global_with_statement = 1`
        : parts.select,
    );
  };
  // Only a query that names a hidden column needs it. A wildcard would return it.
  return yield* ask(false).pipe(
    Effect.catch((error) =>
      !reads.star && found.some(([, source]) => source.hidden.size)
        ? ask(true)
        : Effect.fail(error),
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

const tablesIn = Effect.fn("Schema.tablesIn")(function* (
  state: Snapshot,
  current: Snapshot,
) {
  const later = new Map<string, Later>();
  for (const { name, engine, sql, columns } of state) {
    // A view cannot read a materialized view by its name.
    if (isView(engine)) continue;
    const before = current.find((t) => t.name === name && !isView(t.engine));
    if (JSON.stringify(before?.columns) === JSON.stringify(columns)) continue;
    const hidden = declarations(yield* parseSql(sql))
      .filter((c) =>
        /^(ALIAS|MATERIALIZED|EPHEMERAL)$/.test(String(c.default_specifier)),
      )
      .map((c) => c.name);
    later.set(name, { columns, hidden: new Set(hidden) });
  }
  return later;
});

// The pending views in groups, each with the number of pending statements after
// which local replay still has every view of the group as it was created.
const createdViews = (pending: MigrationSteps) => {
  const groups: { views: MigrationSteps; end: number }[] = [];
  let open: MigrationSteps[number][] = [];
  const close = (end: number) => {
    if (open.length) groups.push({ views: open, end });
    open = [];
  };
  for (const [i, step] of pending.entries()) {
    if (step.kind === "insert") continue;
    if (
      step.kind !== "ordinaryView" ||
      open.some((view) => view.target === step.target)
    )
      close(i);
    if (step.kind === "ordinaryView") open.push(step);
  }
  close(pending.length);
  return groups;
};

const problem = Effect.fn("Schema.problem")(function* (
  frozen: Columns,
  now: Columns,
) {
  // Local replay already refuses a view with a column that is gone.
  const names = new Set(now.map(([name]) => name));
  return yield* outdatedColumn(
    frozen.filter(([name]) => names.has(name)),
    now,
  );
});

// Local replay judges views by its own settings. The target can have others, and
// then a view can keep types there that its query no longer returns. Refuses
// that before the first statement. Returns the views to look at again after the
// last one, and warnings about those that cannot be judged or fixed before.
export const checkKeptViews = Effect.fn("Schema.checkKeptViews")(function* (
  steps: MigrationSteps,
  pending: MigrationSteps,
  current: Snapshot,
  proposed: Snapshot,
  replay: Pick<Replay, "at">,
  retyped: ReadonlySet<string>,
) {
  const kept = yield* keptReaders(steps, retyped);
  const warnings = new Map<string, string>();
  const [first] = pending;
  if (!kept.size || !first) return { kept, warnings };
  const frozen = new Map<string, Columns | undefined>(
    (yield* inspectSchema(
      new Set(current.filter((t) => t.engine === "View").map((t) => t.name)),
    )).map((view) => [view.name, view.columns]),
  );
  const views = new Map<string, Later | undefined>();
  // A table can take the name of a view that was dropped.
  const at = Effect.fnUntraced(function* (state: Snapshot) {
    for (const name of views.keys())
      if (!state.some((t) => t.name === name && t.engine === "View"))
        views.delete(name);
    return new Map([...(yield* tablesIn(state, current)), ...views]);
  });
  const applied = steps.length - pending.length;
  for (const group of createdViews(pending)) {
    const state =
      group.end === pending.length
        ? proposed
        : yield* replay.at(steps.slice(0, applied + group.end));
    const later = yield* at(state);
    for (const { target: name, sql } of group.views) {
      // The names are the same everywhere, and so are declared types.
      const local = state.find((t) => t.name === name)?.columns ?? [];
      const types = (yield* ordinaryParts(sql))?.columns.length
        ? new Map(local)
        : new Map(yield* returns({ name, sql }, later));
      const columns = local.flatMap(([column]) => {
        const type = types.get(column);
        return type === undefined ? [] : [[column, type] as const];
      });
      const known = columns.length > 0 && columns.length === local.length;
      const source = known ? { columns, hidden: new Set() } : undefined;
      views.set(name, source);
      later.set(name, source);
      frozen.set(name, known ? columns : undefined);
    }
  }
  const later = yield* at(proposed);
  const paths = new Set(pending.map((step) => step.path));
  const warn = (path: string, text: string) =>
    warnings.set(path, [warnings.get(path), text].filter(Boolean).join(" "));
  for (const [name, path] of kept) {
    const view = proposed.find((t) => t.name === name);
    if (!view) continue;
    const columns = frozen.get(name);
    const now = yield* returns(view, later);
    const outdated = columns && now && (yield* problem(columns, now));
    if (outdated && paths.has(path))
      return yield* fault(
        path,
        `View ${name} reads what this statement changes. ${outdated} Replace ${name} after this statement with CREATE OR REPLACE VIEW, without a column list.`,
      );
    // An earlier run did this. Let the rest of its migration run.
    if (outdated)
      warn(
        first.path,
        `View ${name} needs another migration. ${outdated} Replace it with CREATE OR REPLACE VIEW, without a column list.`,
      );
    else if (!columns || !now)
      warn(
        paths.has(path) ? path : first.path,
        `The target cannot tell yet whether ${name} keeps the right types. Apply looks again after the last statement.`,
      );
  }
  return { kept, warnings };
});

// The views that return outdated types now, each with the reason.
const outdatedNow = Effect.fn("Schema.outdatedNow")(function* (
  kept: ReadonlyMap<string, string>,
  proposed: Snapshot,
) {
  const found = new Map<string, string>();
  if (!kept.size) return found;
  const db = yield* Database;
  for (const { name, sql, columns } of yield* inspectSchema(
    new Set(kept.keys()),
  )) {
    const view = proposed.find((t) => t.name === name);
    const wanted = view && (yield* ordinaryParts(view.sql));
    const live = yield* ordinaryParts(sql);
    // Only describe SQL that was replayed. Another query is drift, and so are
    // other columns.
    if (
      !wanted ||
      !live ||
      !(yield* sameViewQuery(wanted, live, exact)) ||
      columns.length !== view.columns.length ||
      columns.some(([column], i) => column !== view.columns[i]![0])
    )
      continue;
    const now = yield* returnedColumns(db, wanted.select).pipe(
      Effect.orElseSucceed(() => []),
    );
    const outdated = yield* problem(columns, now);
    if (outdated) found.set(name, outdated);
  }
  return found;
});

const needsAnother = (name: string, outdated: string) =>
  fault(
    name,
    `The migrations ran, but this view needs another one. ${outdated} Replace it with CREATE OR REPLACE VIEW, without a column list.`,
  );

// An earlier run can leave a view with outdated types. That looks like drift if
// local replay sees the new types, but only a migration can repair it. Returns
// the views that the pending statements may start with: those that they repair,
// and those that an unfinished migration left like this. Nobody can tell
// whether somebody changed the view instead, so refuse everything else.
export const awaitsRepair = Effect.fn("Schema.awaitsRepair")(function* (
  applied: MigrationSteps,
  pending: MigrationSteps,
  current: Snapshot,
  retyped: ReadonlySet<string>,
  drifted: ReadonlySet<string>,
) {
  const kept = yield* keptReaders(applied, retyped);
  const latest = new Map(
    (yield* definedViews(applied)).map((step) => [step.target, step.sql]),
  );
  // Declared types are the same everywhere, so this is drift.
  for (const name of kept.keys())
    if ((yield* ordinaryParts(latest.get(name)!))?.columns.length)
      kept.delete(name);
  for (const name of kept.keys()) if (!drifted.has(name)) kept.delete(name);
  const outdated = yield* outdatedNow(kept, current);
  const [next] = pending;
  const allowed = new Set(
    [...outdated.keys()].filter(
      (name) =>
        (next && batchKey(next.path) === batchKey(kept.get(name)!)) ||
        pending.some(
          (step) =>
            (step.kind === "ordinaryView" || step.kind === "dropView") &&
            step.target === name,
        ),
    ),
  );
  if ([...drifted].every((name) => outdated.has(name)))
    for (const [name, reason] of outdated)
      if (!allowed.has(name)) return yield* needsAnother(name, reason);
  return allowed;
});

// The same question after the last statement, when every object exists.
export const checkAppliedViews = Effect.fn("Schema.checkAppliedViews")(
  function* (kept: ReadonlyMap<string, string>, proposed: Snapshot) {
    for (const [name, outdated] of yield* outdatedNow(kept, proposed))
      return yield* needsAnother(name, outdated);
  },
);
