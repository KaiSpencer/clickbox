import * as Effect from "effect/Effect";
import { Database } from "@clickbox/core";
import {
  isView,
  outdatedColumn,
  outdatedColumns,
  returnedColumns,
  type Snapshot,
} from "./catalog.ts";
import { fault, readsOf } from "./changes.ts";
import { ordinaryParts } from "./definition.ts";
import { inspectSchema } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";
import { quoteIdentifier, quoteString } from "./view-writes.ts";

type Columns = Snapshot[number]["columns"];
type View = Pick<Snapshot[number], "name" | "sql">;

const viewsOf = (state: Snapshot) => state.filter((t) => t.engine === "View");

// The views that keep their columns although a view that they read is replaced,
// each with the path of the last statement that does that.
const keptReaders = Effect.fn("Schema.keptReaders")(function* (
  pending: MigrationSteps,
  current: Snapshot,
) {
  const views = new Map<string, View>(viewsOf(current).map((v) => [v.name, v]));
  const kept = new Map<string, string>();
  for (const step of pending) {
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
  return { kept, views };
});

// Asks the target which types a query will return once the pending statements
// have run. A WITH clause stands in for what does not exist yet. Nothing is
// created and no row is read. Undefined means that the target cannot tell.
const returns = Effect.fn("Schema.returns")(function* (
  view: View,
  later: ReadonlyMap<string, Columns | undefined>,
) {
  const db = yield* Database;
  const parts = yield* ordinaryParts(view.sql);
  if (!parts) return undefined;
  const standIns: string[] = [];
  for (const name of (yield* readsOf(view)).tables) {
    if (!later.has(name)) continue;
    const columns = later.get(name);
    if (!columns?.length) return undefined;
    // materialize() because a function can return another type for a constant.
    const values = columns.map(
      ([column, type]) =>
        `materialize(defaultValueOfTypeName(${quoteString(type)})) AS ${quoteIdentifier(column)}`,
    );
    standIns.push(`${quoteIdentifier(name)} AS (SELECT ${values.join(", ")})`);
  }
  return yield* returnedColumns(
    db,
    standIns.length
      ? `WITH ${standIns.join(", ")} SELECT * FROM (${parts.select}\n)`
      : parts.select,
  ).pipe(Effect.orElseSucceed(() => undefined));
});

// Local replay judges views by its own settings. The target can have others, and
// then a view can keep types there that its query no longer returns. Refuses
// that before the first statement. Returns the views to look at again after the
// last one, and a warning for each statement that the target cannot judge yet.
export const checkKeptViews = Effect.fn("Schema.checkKeptViews")(function* (
  pending: MigrationSteps,
  current: Snapshot,
  proposed: Snapshot,
) {
  const { kept, views } = yield* keptReaders(pending, current);
  const unclear = new Map<string, string>();
  if (!kept.size) return { kept, unclear };
  const frozen = new Map<string, Columns | undefined>(
    (yield* inspectSchema(new Set(viewsOf(current).map((v) => v.name)))).map(
      (view) => [view.name, view.columns],
    ),
  );
  // A table declares its types, so they are the same everywhere. A view cannot
  // read a materialized view.
  const later = new Map<string, Columns | undefined>();
  for (const { name, engine, columns } of proposed) {
    if (isView(engine)) continue;
    const before = current.find((t) => t.name === name);
    if (JSON.stringify(before?.columns) !== JSON.stringify(columns))
      later.set(name, columns);
  }
  for (const step of pending) {
    if (step.kind !== "ordinaryView") continue;
    const declared = (yield* ordinaryParts(step.sql))?.columns ?? [];
    const columns = declared.length
      ? declared.map(({ name, type }) => [name, type] as const)
      : yield* returns({ name: step.target, sql: step.sql }, later);
    later.set(step.target, columns);
    frozen.set(step.target, columns);
  }
  for (const [name, path] of kept) {
    const columns = frozen.get(name);
    const now = yield* returns(views.get(name)!, later);
    if (!columns || !now) {
      unclear.set(
        path,
        [
          unclear.get(path),
          `The target cannot tell yet whether ${name} keeps the right types. Apply looks again after the last statement.`,
        ]
          .filter(Boolean)
          .join(" "),
      );
      continue;
    }
    const outdated = yield* outdatedColumn(columns, now);
    if (outdated)
      return yield* fault(
        path,
        `View ${name} reads what this statement replaces. ${outdated} Replace ${name} after this statement with CREATE OR REPLACE VIEW, without a column list.`,
      );
  }
  return { kept, unclear };
});

// The same question after the last statement, when every object exists.
export const checkAppliedViews = Effect.fn("Schema.checkAppliedViews")(
  function* (kept: ReadonlyMap<string, string>) {
    if (!kept.size) return;
    const db = yield* Database;
    for (const { name, sql } of yield* inspectSchema(new Set(kept.keys()))) {
      const outdated = yield* outdatedColumns(db, sql).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (outdated)
        return yield* fault(
          name,
          `All statements ran, but this view needs another migration. ${outdated} Replace it with CREATE OR REPLACE VIEW, without a column list.`,
        );
    }
  },
);
