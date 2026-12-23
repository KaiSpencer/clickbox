import {
  DefinitionName,
  DefinitionText,
  definitionText,
  unmarked,
} from "@clickbox/core/exact";
import { Database, DatabaseError } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { replayReason } from "./catalog.ts";
import { fault } from "./changes.ts";
import { appendingView, definedViews } from "./definition.ts";
import type { MigrationSteps } from "./source.ts";
import type { ViewEdges } from "./validate.ts";

const queries = Schema.Array(Schema.Struct({ query: DefinitionText }));
const tables = Schema.Array(Schema.Struct({ name: Schema.String }));
const columns = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    type: Schema.String,
    default_type: Schema.String,
  }),
);

const exactColumns = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      text: Schema.String,
      name: DefinitionName,
      type: DefinitionText,
    }),
  ),
);

const quoteIdentifier = (name: string) =>
  "`" + unmarked(name.replace(/[\\`]/g, "\\$&")) + "`";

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
        `SELECT ${definitionText("as_select")} AS query FROM system.tables WHERE database = currentDatabase() AND engine = 'MaterializedView' AND name = {name:String}`,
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
        .map((c) => [c.name, { name: c.name, type: c.type }]),
    );
    // DESCRIBE does not show bytes that are not UTF-8, so names can look equal.
    const seen = new Set<string>();
    const alike = new Set<string>();
    if ([...stored.values()].some((c) => (c.name + c.type).includes("\uFFFD")))
      for (const { text, ...column } of yield* exactColumns(
        yield* db.rows(
          `SELECT c.name AS text, ${definitionText("c.name")} AS name, ${definitionText("c.type")} AS type FROM system.columns AS c WHERE database = currentDatabase() AND table = {name:String}`,
          { name: step.destination },
        ),
      )) {
        if (seen.has(text)) alike.add(text);
        seen.add(text);
        if (stored.has(text)) stored.set(text, column);
      }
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
    const lossy = outputs.flatMap((c) =>
      c.name.includes("\uFFFD") ? [c.name] : [],
    );
    if (new Set(lossy).size < lossy.length || lossy.some((c) => alike.has(c)))
      return yield* fault(
        step.path,
        `Cannot check what view ${name} writes, because the names of several columns differ only in bytes that are not UTF-8. Rename them.`,
      );
    const writes = (list: typeof outputs, from = source) => {
      const names = list
        .map((c) => quoteIdentifier(stored.get(c.name)!.name))
        .join(", ");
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
    const same = outputs.map((c) => {
      const column = stored.get(c.name)!;
      return quoteIdentifier(column.name) + " " + column.type;
    });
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
          `View ${name} returns ${output.name} as ${output.type}, which ClickHouse cannot convert to ${stored.get(output.name)!.type} in ${step.destination}. ${fails}`,
        );
    return yield* fault(
      step.path,
      `ClickHouse cannot write what view ${name} returns to ${step.destination}. ${fails}`,
    );
  }
  if (unwritable) return yield* unwritable;
});

// The MODIFY QUERY statements to check when nothing tells which are applied. An
// external table can have changed since a query was replaced, so then check only
// the query that each view has now.
export function uncertainQueries(steps: MigrationSteps, external: boolean) {
  const queries = steps.filter((s) => s.kind === "modifyQuery");
  return external
    ? queries.filter(
        (step) =>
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
