import {
  DefinitionName,
  DefinitionText,
  definitionText,
  unmarked,
} from "@clickbox/core/exact";
import { Database, DatabaseError } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { hidesValue } from "./hidden.ts";
import { readSchema, replayReason, returnedColumns } from "./catalog.ts";
import { parseSql } from "@clickbox/core/parser";
import { fault } from "./changes.ts";
import {
  columnShape,
  readsOtherwise,
  readsStorage,
  storageShape,
} from "./facts.ts";
import { appendingView, definedViews, exactly } from "./definition.ts";
import type { MigrationSteps } from "./source.ts";
import { batchKey, type Reviewed } from "./model.ts";
import type { ViewEdges } from "./validate.ts";
import { creates, destinationOf } from "./objects.ts";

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

export const quoteIdentifier = (name: string) =>
  "`" + unmarked(name.replace(/[\\`]/g, "\\$&")) + "`";

export const quoteString = (value: string) =>
  "'" + value.replace(/[\\']/g, "\\$&") + "'";

// Replay has only the query that ClickHouse returns. With a hidden value, some
// functions, such as encrypt, lose arguments, so the view itself can be right.
// Other mistakes can fail in the same way, so keep the reason. A missing column
// or table never comes from a hidden value.
const failedQuery =
  (
    path: string,
    name: string,
    query: string,
    otherwise: (reason: string) => string,
  ) =>
  <E>(error: E | DatabaseError) =>
    Effect.gen(function* () {
      if (!(error instanceof DatabaseError)) return yield* Effect.fail(error);
      const reason = replayReason(error);
      return yield* fault(
        path,
        otherwise(reason) +
          (!reason.startsWith("UNKNOWN_") && (yield* hidesValue(query))
            ? " ClickHouse also returns [HIDDEN] instead of a value in this query. Some functions, such as encrypt, fail in this check only because of that. Clickbox does not support a view with one, so create it outside your migrations."
            : ""),
      );
    });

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
      creates(s, "materialized view") ? [[s.target, s] as const] : [],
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
    const fails =
      step.kind === "view" && step.refresh
        ? "Every refresh would fail."
        : "Every insert into the source table would fail.";
    const describe = (source: string) =>
      db
        .rows("DESCRIBE TABLE " + source)
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(columns)));
    const source = "(" + view.query + ")";
    const to = destinationOf(step);
    const destination = quoteIdentifier(to);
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
          { name: to },
        ),
      )) {
        if (seen.has(text)) alike.add(text);
        seen.add(text);
        if (stored.has(text)) stored.set(text, column);
      }
    // SELECT * can return more columns than the destination has, once the source
    // gets a new one. ClickHouse ignores the others.
    const outputs = (yield* describe(source).pipe(
      Effect.catch(
        failedQuery(
          step.path,
          name,
          view.query,
          (reason) =>
            `ClickHouse cannot run the query of view ${name}: ${reason}. ${fails}`,
        ),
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
        `View ${name} writes to ${to}, which cannot take new rows. Another view that reads from it fails, or the views lead back to their own source table. ${fails}`,
      );
      continue;
    }
    for (const output of outputs)
      if (!(yield* writes([output])))
        return yield* fault(
          step.path,
          `View ${name} returns ${output.name} as ${output.type}, which ClickHouse cannot convert to ${stored.get(output.name)!.type} in ${to}. ${fails}`,
        );
    return yield* fault(
      step.path,
      `ClickHouse cannot write what view ${name} returns to ${to}. ${fails}`,
    );
  }
  if (unwritable) return yield* unwritable;
});

// Where to check the ordinary views: after the last statement of each migration
// that is not an insert. Any change can leave a view out of date, and a later
// statement in the same migration can still replace the view.
export function viewChecks(steps: MigrationSteps, unapplied: MigrationSteps) {
  const last = new Map<string, string>();
  if (steps.some((s) => s.kind === "ordinaryView")) {
    const paths = new Set(unapplied.map((s) => s.path));
    for (const { kind, path } of steps)
      if (paths.has(path) && kind !== "insert") last.set(batchKey(path), path);
  }
  return new Set(last.values());
}
// The columns that the views read by each view had when that view was created.
export type SourceColumns = Map<string, Map<string, readonly string[]>>;
type Ordinary = Pick<Reviewed, "ordinary">;
const listed = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    columns: Schema.Array(DefinitionName),
  }),
);
const viewColumns = Effect.gen(function* () {
  const db = yield* Database;
  const rows = yield* db
    .rows(
      `SELECT t.name AS name, arrayMap(c -> c.2, arraySort(groupArray((c.position, ${definitionText("c.name")})))) AS columns
      FROM system.tables AS t INNER JOIN system.columns AS c ON c.database = t.database AND c.table = t.name
      WHERE t.database = currentDatabase() AND t.engine = 'View' GROUP BY t.name`,
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(listed)));
  return new Map(rows.map((row) => [row.name, row.columns]));
});

// Call this after each statement that creates an ordinary view.
export const recordSources = Effect.fn("Schema.recordSources")(function* (
  step: MigrationSteps[number],
  { ordinary }: Ordinary,
  known: SourceColumns,
) {
  const reads = ordinary.get(step.path)?.reads;
  if (step.kind !== "ordinaryView" || !reads) return;
  const now = yield* viewColumns;
  known.set(
    step.target,
    new Map([...now].filter(([name]) => reads.tables.has(name))),
  );
});

// A view that is replaced can return its columns in another order, or have new
// ones. The query of a view that reads it can then mean something else, while
// its names and types stay the same.
const checkSources = Effect.fn("Schema.checkSources")(function* (
  steps: MigrationSteps,
  path: string,
  { ordinary }: Ordinary,
  known: SourceColumns,
) {
  const now = yield* viewColumns;
  const last = new Map<string, string>();
  for (const step of steps) {
    if (step.kind === "ordinaryView") last.set(step.target, step.path);
    if (step.path === path) break;
  }
  for (const [name, sources] of known) {
    const reads = ordinary.get(last.get(name) ?? "")?.reads;
    if (!now.has(name) || !reads) continue;
    for (const [source, before] of sources) {
      const after = now.get(source) ?? [];
      if (readsOtherwise(reads, source, before, after))
        return yield* fault(
          path,
          `View ${name} reads ${source}, which now has other columns or another order of columns. The query of ${name} can then return something else without an error. Drop ${name} in this migration and create it again, or replace it with CREATE OR REPLACE VIEW after ${source}.`,
        );
    }
  }
});

const frozenViews = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    query: DefinitionText,
    columns: Schema.Array(Schema.Tuple([DefinitionName, DefinitionText])),
  }),
);
// ClickHouse gives a view its columns and types once, when it creates the view.
// Later it converts what the query returns to them without an error, so 100000
// can be read as 160. Run this only in a disposable chDB session.
export const checkOrdinaryViews = Effect.fn("Schema.checkOrdinaryViews")(
  function* (
    steps: MigrationSteps,
    path: string,
    reviewed: Ordinary,
    known: SourceColumns,
  ) {
    const db = yield* Database;
    const views = yield* db
      .rows(
        `SELECT t.name AS name, any(${definitionText("t.as_select")}) AS query, arrayMap(c -> (c.2, c.3), arraySort(groupArray((c.position, ${definitionText("c.name")}, ${definitionText("c.type")})))) AS columns
        FROM system.tables AS t INNER JOIN system.columns AS c ON c.database = t.database AND c.table = t.name
        WHERE t.database = currentDatabase() AND t.engine = 'View' GROUP BY t.name ORDER BY t.name`,
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(frozenViews)));
    for (const { name, query, columns: kept } of views) {
      const now = new Map(
        yield* returnedColumns(
          db,
          query,
          kept.map(([column]) => column),
        ).pipe(
          Effect.catch(
            failedQuery(
              path,
              name,
              query,
              (reason) =>
                `View ${name} cannot be read after this migration: ${reason}. Drop the view in this migration, or replace it with CREATE OR REPLACE VIEW.`,
            ),
          ),
        ),
      );
      for (const [column, type] of kept) {
        const returned = now.get(column);
        if (returned === undefined)
          return yield* fault(
            path,
            `View ${name} has a column ${column} that its query does not return after this migration. Drop the view in this migration, or replace it with CREATE OR REPLACE VIEW.`,
          );
        if (returned !== type)
          return yield* fault(
            path,
            `View ${name} has ${column} as ${type}, but its query returns ${returned} after this migration. ClickHouse converts the values without an error, so they can be wrong. Replace the view with CREATE OR REPLACE VIEW in this migration, after this change and after every view that it reads. If the view declares its columns, declare the types that its query returns.`,
          );
      }
    }
    yield* checkSources(steps, path, reviewed, known);
  },
);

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
  if (!view || !creates(view, "materialized view") || !edges)
    return void (yield* change);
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

// Run EXCHANGE TABLES. Views follow the names, so each one that uses either name
// gets another table. A view keeps its meaning only if the columns stay the
// same: a new type can lose values, and a new default changes what it reads. Give
// the steps before the swap, as definedViews returns them, or none to skip the
// checks for an applied statement.
export const checkExchange = Effect.fn("Schema.checkExchange")(function* <
  A,
  E,
  R,
>(
  step: Extract<MigrationSteps[number], { kind: "exchangeTables" }>,
  before: MigrationSteps,
  edges: ReadonlyMap<string, ViewEdges> & Pick<Reviewed, "ordinary">,
  change: Effect.Effect<A, E, R>,
) {
  const swapped = [step.target, step.to];
  const views = new Map<string, MigrationSteps[number]>();
  for (const s of before) {
    if (creates(s, "view", "materialized view")) views.set(s.target, s);
    if (s.kind === "dropView") views.delete(s.target);
  }
  const using = [...views.values()].filter((view) => {
    const edge = edges.get(view.path);
    const uses = edge
      ? [edge.destination, ...edge.sources]
      : [...(edges.ordinary.get(view.path)?.reads?.tables ?? [])];
    return swapped.some((name) => uses.includes(name));
  });
  // One with its own rows cannot be created again.
  const instead = (view: MigrationSteps[number]) =>
    view.kind === "storedView"
      ? "This view keeps its own rows, and dropping it would delete them."
      : "Drop the view first and create it again after the swap.";
  if (using.length) {
    const live = yield* readSchema(yield* Database, new Set(swapped));
    const [a, b] = yield* Effect.forEach(swapped, (name) => {
      const table = live.find((t) => t.name === name);
      const sql = table?.sql ?? "";
      return Effect.all({
        columns: Effect.map(exactly(sql, columnShape), (shape) =>
          JSON.stringify([table?.columns, shape]),
        ),
        storage: exactly(sql, storageShape),
      });
    });
    if (a!.columns !== b!.columns)
      return yield* fault(
        step.path,
        `View ${using[0]!.target} uses one of these tables, so both need the same columns with the same types and defaults, in the same order, and the same constraints. ${instead(using[0]!)}`,
      );
    if (a!.storage !== b!.storage)
      for (const view of using)
        if (readsStorage(yield* parseSql(view.sql)))
          return yield* fault(
            step.path,
            `The query of view ${view.target} uses FINAL, SAMPLE or a virtual column, so both tables need the same engine, keys, indexes and projections. ${instead(view)}`,
          );
  }
  yield* change;
});
