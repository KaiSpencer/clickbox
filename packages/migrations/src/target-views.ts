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
import { ordinaryParts, sameViewQuery } from "./definition.ts";
import { declarations } from "./facts.ts";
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

// The views that keep their columns although a view that they read is replaced,
// each with the path of the last statement that does that. A run can stop after
// that statement, so this looks at the whole history.
const keptReaders = Effect.fn("Schema.keptReaders")(function* (
  steps: MigrationSteps,
) {
  const views = new Map<string, View>();
  const kept = new Map<string, string>();
  for (const step of steps) {
    if (step.kind === "dropView") {
      views.delete(step.target);
      kept.delete(step.target);
    }
    if (step.kind !== "ordinaryView") continue;
    for (const view of views.values())
      if ((yield* readsOf(view)).tables.has(step.target))
        kept.set(view.name, step.path);
    views.set(step.target, { name: step.target, sql: step.sql });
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
  for (const name of (yield* readsOf(view)).tables) {
    if (!later.has(name)) continue;
    const source = later.get(name);
    if (!source) return undefined;
    found.push([name, source]);
  }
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
        ? `WITH ${standIns.join(", ")} SELECT * FROM (${parts.select}\n)`
        : parts.select,
    );
  };
  // Only a query that names a hidden column needs it.
  return yield* ask(false).pipe(
    Effect.catch((error) =>
      found.some(([, source]) => source.hidden.size)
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
    const before = current.find((t) => t.name === name);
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
) {
  const kept = yield* keptReaders(steps);
  const warnings = new Map<string, string>();
  const [first] = pending;
  if (!kept.size || !first) return { kept, warnings };
  const frozen = new Map<string, Columns | undefined>(
    (yield* inspectSchema(
      new Set(current.filter((t) => t.engine === "View").map((t) => t.name)),
    )).map((view) => [view.name, view.columns]),
  );
  const views = new Map<string, Later | undefined>();
  const applied = steps.length - pending.length;
  for (const group of createdViews(pending)) {
    const state =
      group.end === pending.length
        ? proposed
        : yield* replay.at(steps.slice(0, applied + group.end));
    const tables = yield* tablesIn(state, current);
    for (const { target: name, sql } of group.views) {
      // The names are the same everywhere, and so are declared types.
      const local = state.find((t) => t.name === name)?.columns ?? [];
      const types = (yield* ordinaryParts(sql))?.columns.length
        ? new Map(local)
        : new Map(
            yield* returns({ name, sql }, new Map([...tables, ...views])),
          );
      const columns = local.flatMap(([column]) => {
        const type = types.get(column);
        return type === undefined ? [] : [[column, type] as const];
      });
      const known = columns.length > 0 && columns.length === local.length;
      views.set(name, known ? { columns, hidden: new Set() } : undefined);
      frozen.set(name, known ? columns : undefined);
    }
  }
  const later = new Map([...(yield* tablesIn(proposed, current)), ...views]);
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
        `View ${name} reads what this statement replaces. ${outdated} Replace ${name} after this statement with CREATE OR REPLACE VIEW, without a column list.`,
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

// The same question after the last statement, when every object exists.
export const checkAppliedViews = Effect.fn("Schema.checkAppliedViews")(
  function* (kept: ReadonlyMap<string, string>, proposed: Snapshot) {
    if (!kept.size) return;
    const db = yield* Database;
    for (const { name, sql, columns } of yield* inspectSchema(
      new Set(kept.keys()),
    )) {
      const view = proposed.find((t) => t.name === name);
      const wanted = view && (yield* ordinaryParts(view.sql));
      const live = yield* ordinaryParts(sql);
      // Only describe SQL that was replayed. Another query is drift.
      if (!wanted || !live || !(yield* sameViewQuery(wanted, live, exact)))
        continue;
      const now = yield* returnedColumns(db, wanted.select).pipe(
        Effect.orElseSucceed(() => []),
      );
      const outdated = yield* problem(columns, now);
      if (outdated)
        return yield* fault(
          name,
          `The migrations ran, but this view needs another one. ${outdated} Replace it with CREATE OR REPLACE VIEW, without a column list.`,
        );
    }
  },
);
