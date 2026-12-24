import * as Effect from "effect/Effect";
import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import {
  asShown,
  exact,
  isView,
  effective,
  outdatedColumn,
  returnedColumns,
  type Snapshot,
} from "./catalog.ts";
import { fault, readsOf } from "./changes.ts";
import {
  definedViews,
  ordinaryParts,
  plainInvoker,
  sameViewQuery,
} from "./definition.ts";
import { declarations, hasScalarSubquery, hidesOuterWith } from "./facts.ts";
import { batchKey, rebuildsIn, waits } from "./model.ts";
import { inspectSchema, type Replay } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";
import { quoteIdentifier, quoteString } from "./view-writes.ts";
import { creates } from "./objects.ts";

type Columns = Snapshot[number]["columns"];
type View = Pick<Snapshot[number], "name" | "sql">;
// What a query will find under a name that is not on the target yet, or not like
// this. Some of its columns can be hidden from a wildcard.
type Later = { readonly columns: Columns; readonly hides: boolean };
type Names = ReadonlyMap<string, Later | undefined>;

// The views that keep their columns although something that they read gets new
// ones, each with the path of the last statement that does that. A view that
// declares its columns can be wrong from the start. A run can stop after such a
// statement, so this looks at the whole history.
const keptReaders = Effect.fn("Schema.keptReaders")(function* (
  steps: MigrationSteps,
  // The paths of the statements that give a column another type.
  retyped: ReadonlySet<string>,
) {
  const views = new Map<string, ReadonlySet<string>>();
  const kept = new Map<string, string>();
  for (const step of effective(steps)) {
    if (step.kind === "dropView") {
      views.delete(step.target);
      kept.delete(step.target);
    }
    // What a view finds under a name can be something else from here on. Both
    // tables of an EXCHANGE TABLES have the same columns if a view reads one.
    const changed =
      step.kind === "renameTable"
        ? step.to
        : creates(step, "table", "view") || retyped.has(step.path)
          ? step.target
          : undefined;
    if (changed === undefined) continue;
    for (const [name, tables] of views)
      if (tables.has(changed)) kept.set(name, step.path);
    if (step.kind !== "ordinaryView") continue;
    const { tables } = yield* readsOf({ name: step.target, sql: step.sql });
    views.set(step.target, tables);
    if ((yield* ordinaryParts(step.sql))?.columns.length)
      kept.set(step.target, step.path);
    else kept.delete(step.target);
  }
  return kept;
});

// Asks the target which types a query will return. A WITH clause stands in for
// what is not there yet. Nothing is created and no row is read. Undefined means
// that the target cannot tell.
const returns = Effect.fn("Schema.returns")(function* (
  view: View,
  columns: Columns,
  later: Names,
  // A pending statement creates the view or changes what it reads.
  affected: boolean,
) {
  const db = yield* Database;
  const parts = yield* ordinaryParts(view.sql);
  if (!parts) return undefined;
  const found: (readonly [string, Later])[] = [];
  const reads = yield* readsOf(view);
  for (const name of reads.tables) {
    if (!later.has(name)) continue;
    const source = later.get(name);
    // Whether a wildcard returns a hidden column depends on the wildcard, its
    // place and the settings.
    if (!source || (source.hides && reads.star)) return undefined;
    found.push([name, source]);
  }
  if (affected || found.length) {
    const query = yield* parseSql(parts.select);
    // It would read what is there now, and not the stand-ins.
    if (found.length && hidesOuterWith(query)) return undefined;
    // Its value can decide a type. The stand-ins do not have the real rows, and
    // the pending statements can write others.
    if (hasScalarSubquery(query)) return undefined;
  }
  const standIns = found.map(([name, { columns }]) => {
    // materialize() because a function can return another type for a constant.
    const values = columns.map(
      ([column, type]) =>
        `materialize(defaultValueOfTypeName(${quoteString(type)})) AS ${quoteIdentifier(column)}`,
    );
    return `${quoteIdentifier(name)} AS (SELECT ${values.join(", ")})`;
  });
  return yield* returnedColumns(
    db,
    parts.select,
    columns.map(([name]) => name),
    standIns,
  ).pipe(Effect.orElseSucceed(() => undefined));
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
    const hides = declarations(yield* parseSql(sql)).some((c) =>
      /^(ALIAS|MATERIALIZED|EPHEMERAL)$/.test(String(c.default_specifier)),
    );
    later.set(name, { columns, hides });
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
// last one, and warnings about those that cannot be judged or fixed before. A run
// that stops at a backfill can leave the views like that for a long time, so
// this also looks at the views at each of these stops.
export const checkKeptViews = Effect.fn("Schema.checkKeptViews")(function* (
  steps: MigrationSteps,
  pending: MigrationSteps,
  current: Snapshot,
  proposed: Snapshot,
  replay: Pick<Replay, "at">,
  retyped: ReadonlySet<string>,
  // How many pending statements run before a rebuild waits for its copy.
  copy = pending.length,
) {
  const applied = steps.length - pending.length;
  const stops = new Map<number, { kept: Kept; expected: Snapshot }>();
  const texts = new Map<string, Set<string>>();
  const warn = (path: string, text: string) =>
    texts.set(path, new Set([...(texts.get(path) ?? []), text]));
  // A run also stops at a rebuild whose table has rows by then. That is likely
  // only if it has some now or if a statement before the copy can bring some.
  // An insert can do that through a view.
  const copies = new Map(
    rebuildsIn(steps)
      .filter((r) => pending.includes(r.swap))
      .map((r) => [
        pending.indexOf(pending.includes(r.copy) ? r.copy : r.swap),
        r.table,
      ]),
  );
  const fills = (step: MigrationSteps[number], table: string | undefined) =>
    step.kind === "insert"
      ? !step.copy
      : (step.kind === "renameTable" || step.kind === "exchangeTables") &&
        (step.to === table || step.target === table);
  for (const [i, next] of pending.entries()) {
    if (!copies.has(i) && !waits(pending, i)) continue;
    const before = steps.slice(0, applied + i);
    const kept = yield* keptReaders(before, retyped);
    if (!kept.size) continue;
    const expected = i ? yield* replay.at(before) : current;
    stops.set(i, { kept, expected });
    if (
      !waits(pending, i) &&
      i !== copy &&
      !pending.slice(0, i).some((step) => fills(step, copies.get(i)))
    )
      continue;
    yield* checkUntil(
      { kept, steps: before, pending: pending.slice(0, i), next },
      current,
      expected,
      replay,
      warn,
    );
  }
  const kept = yield* keptReaders(steps, retyped);
  yield* checkUntil({ kept, steps, pending }, current, proposed, replay, warn);
  const warnings = new Map(
    [...texts].map(([path, all]) => [path, [...all].join(" ")]),
  );
  return { kept, stops, warnings };
});

type Kept = ReadonlyMap<string, string>;
const checkUntil = Effect.fn("Schema.checkUntil")(function* (
  run: {
    readonly kept: Kept;
    readonly steps: MigrationSteps;
    readonly pending: MigrationSteps;
    // Waits for a backfill or a copy, so the run can stop before it.
    readonly next?: MigrationSteps[number];
  },
  current: Snapshot,
  proposed: Snapshot,
  replay: Pick<Replay, "at">,
  warn: (path: string, text: string) => void,
) {
  const { kept, steps, pending, next } = run;
  const [first] = pending;
  if (!kept.size || !first) return;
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
        : new Map(yield* returns({ name, sql }, local, later, true));
      const columns = local.flatMap(([column]) => {
        const type = types.get(column);
        return type === undefined ? [] : [[column, type] as const];
      });
      const known = columns.length > 0 && columns.length === local.length;
      const source = known ? { columns, hides: false } : undefined;
      views.set(name, source);
      later.set(name, source);
      frozen.set(name, known ? columns : undefined);
    }
  }
  const later = yield* at(proposed);
  const paths = new Set(pending.map((step) => step.path));
  for (const [name, path] of kept) {
    const view = proposed.find((t) => t.name === name);
    // What an earlier run left is known, and a later statement can repair it.
    if (!view || (next && !paths.has(path))) continue;
    const columns = frozen.get(name);
    const now = yield* returns(view, view.columns, later, paths.has(path));
    const outdated = columns && now && (yield* problem(columns, now));
    if (outdated && paths.has(path))
      return yield* fault(
        path,
        pending.some((step) => step.path === path && step.target === name)
          ? `View ${name} declares other types than its query returns. ${outdated} Remove the column list.`
          : `View ${name} reads what this statement changes. ${outdated} Replace ${name} after this statement with CREATE OR REPLACE VIEW, without a column list.${next ? ` Do that before ${batchKey(next.path)}, which waits for a ${next.kind === "insert" && next.copy ? "copy" : "backfill"}.` : ""}`,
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
    const live = yield* ordinaryParts(yield* plainInvoker(sql));
    // The target can hide a key that the query needs.
    const [shown] = view
      ? yield* asShown([view], [{ ...view, sql: yield* plainInvoker(sql) }])
      : [];
    const same = shown && (yield* ordinaryParts(shown.sql));
    // Only describe SQL that was replayed. Another query is drift, and so are
    // other columns.
    if (
      !wanted ||
      !live ||
      !same ||
      !(yield* sameViewQuery(same, live, exact)) ||
      columns.length !== view.columns.length ||
      columns.some(([column], i) => column !== view.columns[i]![0])
    )
      continue;
    const now = yield* returnedColumns(
      db,
      wanted.select,
      columns.map(([column]) => column),
    ).pipe(Effect.orElseSucceed(() => []));
    const outdated = yield* problem(columns, now);
    if (outdated) found.set(name, outdated);
  }
  return found;
});

const needsAnother = (views: readonly (readonly [string, string])[]) =>
  fault(
    views.map(([name]) => name).join(", "),
    views.length === 1
      ? `The migrations ran, but this view needs another one. ${views[0]![1]} Replace it with CREATE OR REPLACE VIEW, without a column list.`
      : `The migrations ran, but these views need another one. ${views.map(([name, outdated]) => `${name}: ${outdated}`).join(" ")} Replace each one with CREATE OR REPLACE VIEW, without a column list, after the views that it reads.`,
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
  const refused = [...outdated].filter(([name]) => !allowed.has(name));
  if (refused.length && [...drifted].every((name) => outdated.has(name)))
    return yield* needsAnother(refused);
  return allowed;
});

// The same question when a run stops at a backfill. A later migration can
// replace these views, so this only says which ones are outdated until then.
export const outdatedUntilLater = Effect.fn("Schema.outdatedUntilLater")(
  function* (kept: Kept, expected: Snapshot) {
    const texts = [...(yield* outdatedNow(kept, expected))].map(
      ([name, outdated]) =>
        `Do not read view ${name} until a migration replaces it. ${outdated}`,
    );
    return texts.map((text) => "\n" + text).join("");
  },
);

// The same question after the last statement, when every object exists.
export const checkAppliedViews = Effect.fn("Schema.checkAppliedViews")(
  function* (kept: ReadonlyMap<string, string>, proposed: Snapshot) {
    const outdated = [...(yield* outdatedNow(kept, proposed))];
    if (outdated.length) return yield* needsAnother(outdated);
  },
);
