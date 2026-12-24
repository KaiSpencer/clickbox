import { DefinitionText, definitionText } from "@clickbox/core/exact";
import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";
import { definedViews, viewParts } from "./definition.ts";
import { trigger } from "./facts.ts";
import type { MigrationSteps } from "./source.ts";
import { creates, destinationOf, objectOf } from "./objects.ts";

export const destinationView = Schema.is(
  Schema.Struct({
    refresh_strategy: Schema.optional(
      Schema.Struct({ append: Schema.optional(Schema.Boolean) }),
    ),
    targets: Schema.optional(
      Schema.Struct({
        targets: Schema.Array(
          Schema.Struct({
            kind: Schema.String,
            table_database: Schema.optional(Schema.String),
            table_name: Schema.optional(Schema.String),
            // The view keeps its rows in a hidden table of its own.
            inner_engine: Schema.optional(Schema.Unknown),
          }),
        ),
      }),
    ),
  }),
);
// Whether a view writes to a table of its own choice. Any other view stores its
// rows in an inner table.
export const namesTarget = Schema.is(
  Schema.Struct({
    targets: Schema.Struct({
      targets: Schema.Tuple([
        Schema.Struct({ table_name: Schema.NonEmptyString }),
      ]),
    }),
  }),
);

export const viewRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      db: Schema.String,
      local: Schema.String,
      name: Schema.String,
      engine: Schema.String,
      sql: DefinitionText,
    }),
  ),
);
// The server gives an empty definition for a moment while another session
// creates or drops the object. Some versions always do without the privilege to
// read it. Never take an object like that for one without dependencies.
export const readable = Effect.fn("Migration.readable")(function* <
  A extends {
    readonly db: string;
    readonly name: string;
    readonly sql: string;
  },
  E,
  R,
>(read: Effect.Effect<readonly A[], E, R>) {
  for (let attempt = 0; ; attempt++) {
    const rows = yield* read;
    const hidden = rows.find((row) => !row.sql);
    if (!hidden) return rows;
    if (attempt === 5)
      return yield* fault(
        hidden.db + "." + hidden.name,
        "Cannot read the definition of this object, which may depend on the tables that change. Another session may be creating or dropping it. If not, grant SHOW on it to this account.",
      );
    yield* Effect.sleep(200);
  }
});
export const mentions = (sql: string, table: string) =>
  new RegExp("(^|\\W)" + table + "(\\W|$)").test(sql);

const materializedViews = readable(
  Effect.gen(function* () {
    const db = yield* Database;
    return yield* viewRows(
      yield* db.rows(
        `SELECT database AS db,currentDatabase() AS local,name,engine,${definitionText("create_table_query")} AS sql FROM system.tables WHERE engine='MaterializedView' ORDER BY db,name`,
      ),
    );
  }),
);
// The tables of the current database that a view writes to.
type LiveView = typeof destinationView extends ((
  value: unknown,
) => value is infer V)
  ? V
  : never;
const writesTo = (
  { targets }: LiveView,
  row: { readonly db: string; readonly local: string },
) =>
  (targets?.targets ?? []).flatMap((target) =>
    target.kind === "To" &&
    target.table_name &&
    (target.table_database || row.db) === row.local
      ? [target.table_name]
      : [],
  );

// Tables of the current database that a view with REFRESH and without APPEND
// writes to, each with the name of that view. Every refresh swaps in a new table
// made from the definition at its start. An ALTER, INSERT, DROP or RENAME in
// between is then undone, although ClickHouse accepted it.
export const replacingViews = Effect.fn("Migration.replacingViews")(function* (
  tables: Iterable<string>,
  managed: ReadonlySet<string> = new Set(),
) {
  const wanted = new Set(tables);
  const found = new Map<string, string>();
  if (!wanted.size) return found;
  const views = yield* materializedViews;
  for (const row of views) {
    if (row.db === row.local && managed.has(row.name)) continue;
    if (!/\bREFRESH\b/i.test(row.sql)) continue;
    const ast = yield* Effect.option(parseSql(row.sql));
    if (ast._tag === "None" || !destinationView(ast.value)) {
      // Only a view that names one of these tables can replace it.
      if (![...wanted].some((table) => mentions(row.sql, table))) continue;
      return yield* fault(
        row.db + "." + row.name,
        "Cannot tell whether this view replaces its table on every refresh.",
      );
    }
    const refresh = ast.value.refresh_strategy;
    if (!refresh || refresh.append) continue;
    for (const table of writesTo(ast.value, row))
      if (wanted.has(table)) found.set(table, row.db + "." + row.name);
  }
  return found;
});

// Refuse statements whose effect a refresh of an unmanaged view would undo.
export const checkReplacingViews = Effect.fn("Migration.checkReplacingViews")(
  function* (
    pending: MigrationSteps,
    managed: readonly { name: string; engine: string; sql?: string }[],
  ) {
    const own = managed.filter(
      (t) => objectOf(t.engine) === "materialized view",
    );
    const uses: { path: string; table: string; reason: string }[] = [];
    for (const step of pending) {
      if (
        creates(step, "table", "view", "materialized view") ||
        step.kind === "dropView" ||
        step.kind === "modifyQuery" ||
        step.kind === "modifyRefresh"
      )
        continue;
      const reason = "which can undo this change";
      uses.push({ path: step.path, table: step.target, reason });
      if (step.kind === "renameTable" || step.kind === "exchangeTables")
        uses.push({ path: step.path, table: step.to, reason });
    }
    // A new query keeps the TO table and the schedule of its view.
    const scheduled = new Set<string>();
    for (const view of own)
      if (view.sql && (yield* viewParts(view.sql))?.refresh)
        scheduled.add(view.name);
    const existing = new Map(own.map((t) => [t.name, t.name]));
    for (const [i, step] of (yield* definedViews(
      pending,
      existing,
    )).entries()) {
      if (step.kind === "dropView") scheduled.delete(step.target);
      if (!creates(step, "materialized view")) continue;
      const created = creates(pending[i]!, "materialized view");
      if (created) {
        scheduled.delete(step.target);
        if (step.kind === "view" && step.refresh) scheduled.add(step.target);
        uses.push({
          path: step.path,
          table: destinationOf(step),
          reason: "and would delete the rows that " + step.target + " writes",
        });
      }
      if (scheduled.has(step.target)) continue;
      const ast: { select?: unknown } = yield* parseSql(step.sql);
      const source = trigger(ast.select);
      if (source)
        uses.push({
          path: step.path,
          table: source,
          reason:
            "and incremental views such as " +
            step.target +
            " do not see the refreshed rows",
        });
    }
    const found = yield* replacingViews(
      uses.map((use) => use.table),
      new Set(own.map((t) => t.name)),
    );
    for (const { path, table, reason } of uses) {
      const view = found.get(table);
      if (view)
        return yield* fault(
          path,
          `View ${view}, which Clickbox does not manage, replaces ${table} on every refresh, ${reason}. Review and drop that view first.`,
        );
    }
  },
);

const dependents = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      table: Schema.String,
      db: Schema.String,
      view: Schema.String,
      local: Schema.String,
    }),
  ),
);
// The other way round: a pending view that replaces its table, and unmanaged
// views that write to that table or that inserts into it run.
export const checkReplacedTables = Effect.fn("Migration.checkReplacedTables")(
  function* (
    pending: MigrationSteps,
    managed: readonly { name: string; engine: string }[],
  ) {
    const created = pending.flatMap((s) =>
      s.kind === "view" && s.replaces ? [s] : [],
    );
    if (!created.length) return;
    const own = new Set(
      managed
        .filter((t) => objectOf(t.engine) === "materialized view")
        .map((t) => t.name),
    );
    const db = yield* Database;
    const views = yield* materializedViews;
    for (const row of views) {
      if (row.db === row.local && own.has(row.name)) continue;
      const name = row.db + "." + row.name;
      const ast = yield* Effect.option(parseSql(row.sql));
      for (const step of created) {
        const table = step.destination;
        if (ast._tag === "None" || !destinationView(ast.value)) {
          if (!mentions(row.sql, table)) continue;
          return yield* fault(name, "Cannot inspect live view dependencies.");
        }
        if (writesTo(ast.value, row).includes(table))
          return yield* fault(
            step.path,
            `View ${step.target} replaces ${table} on every refresh and would delete the rows that ${name} writes, which Clickbox does not manage. Review and drop ${name} first.`,
          );
      }
    }
    // The server lists only the views that an insert runs.
    const rows = yield* Effect.flatMap(
      db.rows(
        "SELECT name AS table, currentDatabase() AS local, arrayJoin(arrayZip(dependencies_database, dependencies_table)) AS dep, dep.1 AS db, dep.2 AS view FROM system.tables WHERE database = currentDatabase() AND has(JSONExtract({tables:String}, 'Array(String)'), name)",
        { tables: JSON.stringify(created.map((s) => s.destination)) },
      ),
      dependents,
    );
    for (const { table, db: home, view, local } of rows) {
      if (home === local && own.has(view)) continue;
      const step = created.find((s) => s.destination === table)!;
      return yield* fault(
        step.path,
        `Refreshed rows of ${table} do not reach incremental views, and ${home}.${view}, which Clickbox does not manage, reads it. Review and drop ${home}.${view} first.`,
      );
    }
  },
);
