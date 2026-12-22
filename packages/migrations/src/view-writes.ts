import { Database, DatabaseError } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { replayReason } from "./catalog.ts";
import { parseSql } from "@clickbox/core/parser";
import { fault } from "./changes.ts";
import { constraints } from "./facts.ts";
import { appendingView, definedViews } from "./definition.ts";
import type { MigrationSteps } from "./source.ts";
import type { ViewEdges } from "./validate.ts";

const queries = Schema.Array(Schema.Struct({ query: Schema.String }));
const tables = Schema.Array(Schema.Struct({ name: Schema.String }));
const columns = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    type: Schema.String,
    default_type: Schema.String,
  }),
);

const quoteIdentifier = (name: string) =>
  "`" + name.replace(/[\\`]/g, "\\$&") + "`";

const quoteString = (value: string) =>
  "'" + value.replace(/[\\']/g, "\\$&") + "'";

// ClickHouse creates a view whose results cannot be converted to the types of
// its destination, and then refuses every insert into the source. Ask it to
// plan the write without any rows. Run this only in a disposable chDB session,
// after the last statement: a broken view that a later migration drops must not
// block that migration.
export const checkViewWrites = Effect.fn("Schema.checkViewWrites")(function* (
  steps: MigrationSteps,
  edges: ReadonlyMap<string, ViewEdges>,
) {
  const db = yield* Database;
  const views = new Map(
    (yield* definedViews(steps)).flatMap((s) =>
      s.kind === "view" ? [[s.target, s] as const] : [],
    ),
  );
  let unwritable: ReturnType<typeof fault> | undefined;
  for (const [name, step] of views) {
    const [view] = yield* db
      .rows(
        "SELECT as_select AS query FROM system.tables WHERE database = currentDatabase() AND engine = 'MaterializedView' AND name = {name:String}",
        { name },
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(queries)));
    if (!view) continue;
    const broken = edges.get(step.path)?.broken;
    if (broken) return yield* fault(step.path, broken);
    const fails = step.refresh
      ? "Every refresh would fail."
      : "Every insert into the source table would fail.";
    const describe = (source: string) =>
      db
        .rows("DESCRIBE TABLE " + source)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(columns)));
    const source = "(" + view.query + ")";
    const destination = quoteIdentifier(step.destination);
    const stored = new Map(
      (yield* describe(destination))
        .filter((c) => !/^(MATERIALIZED|ALIAS)$/.test(c.default_type))
        .map((c) => [c.name, c.type]),
    );
    // SELECT * can return more columns than the destination has, once the source
    // gets a new one. ClickHouse ignores the others.
    const outputs = (yield* describe(source).pipe(
      Effect.mapError((error) =>
        error instanceof DatabaseError
          ? fault(
              step.path,
              `ClickHouse cannot run the query of view ${name}: ${replayReason(error)}. ${fails}`,
            )
          : error,
      ),
    )).filter((c) => stored.has(c.name));
    if (!outputs.length) continue;
    const writes = (list: typeof outputs, from = source) => {
      const names = list.map((c) => quoteIdentifier(c.name)).join(", ");
      return db
        .command(
          `INSERT INTO ${destination} (${names}) SELECT ${names} FROM ${from} LIMIT 0`,
        )
        .pipe(Effect.isSuccess);
    };
    if (yield* writes(outputs)) continue;
    // An insert into the destination also runs the views that read from it. If
    // the table cannot take rows of its own types, one of those views is at fault.
    // null() gives no rows of these types. The destination cannot be read
    // instead, because it does not store an EPHEMERAL column.
    const same = outputs.map(
      (c) => quoteIdentifier(c.name) + " " + stored.get(c.name),
    );
    if (!(yield* writes(outputs, `null(${quoteString(same.join(", "))})`))) {
      unwritable ??= fault(
        step.path,
        `View ${name} writes to ${step.destination}, which cannot take new rows. Another view that reads from it fails, or the views lead back to their own source table. ${fails}`,
      );
      continue;
    }
    for (const output of outputs)
      if (!(yield* writes([output])))
        return yield* fault(
          step.path,
          `View ${name} returns ${output.name} as ${output.type}, which ClickHouse cannot convert to ${stored.get(output.name)} in ${step.destination}. ${fails}`,
        );
    return yield* fault(
      step.path,
      `ClickHouse cannot write what view ${name} returns to ${step.destination}. ${fails}`,
    );
  }
  if (unwritable) return yield* unwritable;
});

// The MODIFY QUERY and EXCHANGE TABLES statements to check when nothing tells
// which are applied. An external table can have changed since a query was
// replaced, so then check only the query that each view has now.
export function uncertainQueries(steps: MigrationSteps, external: boolean) {
  const queries = steps.filter(
    (s) => s.kind === "modifyQuery" || s.kind === "exchangeTables",
  );
  return external
    ? queries.filter(
        (step) =>
          step.kind === "exchangeTables" ||
          !steps
            .slice(steps.indexOf(step) + 1)
            .some(
              (later) =>
                later.target === step.target &&
                (later.kind === "modifyQuery" || later.kind === "dropView"),
            ),
      )
    : queries;
}

// Run a MODIFY QUERY, given as the view that it defines. ClickHouse accepts a
// query here that returns a column its TO table does not have, and inserts then
// leave that column out without an error. CREATE refuses it, so create the same
// view under another name first. Then check that the view can write. Another
// statement may follow much later, or never, so the last one is too late. Give
// no edges to skip both for an applied statement: an external table can have
// changed since then.
export const checkNewQuery = Effect.fn("Schema.checkNewQuery")(function* <
  A,
  E,
  R,
>(
  view: MigrationSteps[number] | undefined,
  edges: ReadonlyMap<string, ViewEdges> | undefined,
  change: Effect.Effect<A, E, R>,
) {
  if (view?.kind !== "view" || !edges) return void (yield* change);
  const db = yield* Database;
  const used = new Set(
    (yield* db
      .rows("SELECT name FROM system.tables WHERE database = currentDatabase()")
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(tables)))).map(
      (t) => t.name,
    ),
  );
  let name = "_clickbox_view";
  while (used.has(name)) name += "_";
  for (const sql of [
    (yield* appendingView(view.sql)).replace(
      `VIEW ${view.target} `,
      `VIEW ${name} `,
    ),
    `DROP VIEW ${name} SYNC`,
  ])
    yield* db
      .command(sql)
      .pipe(
        Effect.mapError((e) =>
          fault(view.path, "Schema replay failed: " + replayReason(e)),
        ),
      );
  yield* change;
  yield* checkViewWrites([view], edges);
});

const shapes = Schema.Array(
  Schema.Struct({
    table: Schema.String,
    name: Schema.String,
    kind: Schema.String,
    expression: Schema.String,
  }),
);
// Run EXCHANGE TABLES. Views follow the names, so each one that uses either name
// gets another table. The checks of a view and of later statements go by its
// column names, so those must stay the same. Types can differ if the view can
// still write. Give the steps before the swap, as definedViews returns them, or
// none to skip the checks for an applied statement. An external table can have
// changed since the swap. Give their names if that is possible, to leave out the
// writes of views that depend on one.
export const checkExchange = Effect.fn("Schema.checkExchange")(function* <
  A,
  E,
  R,
>(
  step: Extract<MigrationSteps[number], { kind: "exchangeTables" }>,
  before: MigrationSteps,
  edges: ReadonlyMap<string, ViewEdges>,
  change: Effect.Effect<A, E, R>,
  external: ReadonlySet<string> = new Set(),
) {
  const swapped = [step.target, step.to];
  const views = new Map<string, MigrationSteps[number]>();
  for (const s of before) {
    if (s.kind === "view") views.set(s.target, s);
    if (s.kind === "dropView") views.delete(s.target);
  }
  const using = [...views.values()].filter((view) => {
    const edge = edges.get(view.path);
    return (
      edge &&
      swapped.some((name) =>
        [edge.destination, ...edge.sources, ...edge.members].includes(name),
      )
    );
  });
  if (using.length) {
    const db = yield* Database;
    const rows = yield* db
      .rows(
        "SELECT table, name, default_kind AS kind, if(default_kind IN ('ALIAS','EPHEMERAL'), default_expression, '') AS expression FROM system.columns WHERE database = currentDatabase() AND table IN ({a:String}, {b:String}) ORDER BY table, position",
        { a: step.target, b: step.to },
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(shapes)));
    const [a, b] = swapped.map((table) =>
      JSON.stringify(
        rows
          .filter((row) => row.table === table)
          .map(({ name, kind, expression }) => [
            name,
            // Views read these alike, and a view can write both.
            kind === "DEFAULT" ? "" : kind,
            expression,
          ]),
      ),
    );
    if (a !== b)
      return yield* fault(
        step.path,
        `View ${using[0]!.target} uses one of these tables, so both need the same columns in the same order, and the same MATERIALIZED, ALIAS and EPHEMERAL columns. Drop the view first and create it again after the swap.`,
      );
    // A write without rows does not test a constraint.
    const writer = using.find((view) =>
      swapped.includes(edges.get(view.path)!.destination),
    );
    if (writer) {
      const definitions = yield* db
        .rows(
          "SELECT create_table_query AS query FROM system.tables WHERE database = currentDatabase() AND name IN ({a:String}, {b:String})",
          { a: step.target, b: step.to },
        )
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(queries)));
      const [first, second] = yield* Effect.forEach(definitions, ({ query }) =>
        Effect.map(parseSql(query), (ast) => JSON.stringify(constraints(ast))),
      );
      if (first !== second)
        return yield* fault(
          step.path,
          `View ${writer.target} writes to one of these tables, so both need the same constraints. Rows that fail a new one would make every insert into the view's source fail. Drop the view first and create it again after the swap.`,
        );
    }
  }
  yield* change;
  // An insert into a view's table also runs the views that read from it.
  const uncertain = (view: MigrationSteps[number]) => {
    const found = new Set([view]);
    for (const next of found) {
      const edge = edges.get(next.path);
      if (!edge) continue;
      if ([...edge.sources, ...edge.members].some((n) => external.has(n)))
        return true;
      for (const other of views.values())
        if (edges.get(other.path)?.source === edge.destination)
          found.add(other);
    }
    return false;
  };
  yield* checkViewWrites(
    using.filter((view) => !uncertain(view)),
    edges,
  ).pipe(
    Effect.mapError((error) =>
      error._tag === "InvalidMigration"
        ? fault(step.path, "After this swap: " + error.reason)
        : error,
    ),
  );
});
