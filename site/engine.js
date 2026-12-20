import { createChdb } from "./node_modules/chdb-wasm/dist/workers.js";
import { typeOf } from "../packages/clickbox/src/sql.ts";
import {
  classifyMigration,
  editorTokens,
  migrationStatements,
} from "../packages/core/src/lexer.ts";
import { Parser } from "../packages/core/src/wasm.ts";
import { analyze } from "../packages/analyzer/src/index.ts";
import { inspectQuery } from "../packages/analyzer/src/query.ts";
import {
  AnalysisEngine,
  DatabaseError,
  schemaReason,
} from "../packages/core/src/index.ts";
import { queryModule } from "../packages/mapper/src/editor.ts";
import * as Effect from "effect/Effect";
import {
  runtimeFiles,
  runtimeFile,
  discardRuntimeFile,
} from "./runtime-cache.js";
import { seed } from "./dist/worker-input.js";
const progress = (status) => self.postMessage({ status });
export const tables = new Map();
// Declared migration history of the sandbox, as `clickbox migrate` reads it.
export const history = [];
let db, connection;
// The browser engine's ClickHouse version, shown beside every preview.
export let version;
export async function rows(
  sql,
  bindings = {},
  format = "JSONEachRow",
  on = connection,
) {
  for (const [key, value] of Object.entries(bindings)) {
    if (!/^\w+$/.test(key)) throw Error("Invalid parameter name");
    await on.query(
      "SET param_" + key + "='" + String(value).replace(/[\\']/g, "\\$&") + "'",
    );
  }
  const r = await on.query(sql, format);
  return r
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
async function refresh(name) {
  const columns = (await rows("DESCRIBE TABLE " + name)).map(
    ({ name, type }) => [name, type],
  );
  const data = await rows(
    "SELECT * FROM " + name + " LIMIT 50",
    {},
    "JSONStringsEachRow",
  );
  const [{ total }] = await rows("SELECT count() AS total FROM " + name);
  tables.set(name, { name, columns, data, total: Number(total) });
}
async function compile(response) {
  let count = 0;
  const stream = response.body
    .pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          const prev = Math.floor(count / 1e6);
          count += chunk.length;
          if (Math.floor(count / 1e6) > prev)
            progress(
              "Loading sample database · " + Math.floor(count / 1e6) + " MB",
            );
          controller.enqueue(chunk);
        },
      }),
    )
    .pipeThrough(new DecompressionStream("gzip"));
  return WebAssembly.compileStreaming(
    new Response(stream, { headers: { "Content-Type": "application/wasm" } }),
  );
}
async function load(url, consume) {
  const response = await runtimeFile(url);
  try {
    return await consume(response);
  } catch (error) {
    await discardRuntimeFile(url);
    throw error;
  }
}
export async function open(factory) {
  progress("Loading sample database…");
  const [database, parser] = runtimeFiles;
  const [module] = await Promise.all([
    load(database, compile),
    load(parser, async (response) =>
      Parser.init({ bytes: await response.arrayBuffer() }),
    ),
  ]);
  progress("Preparing tables…");
  await prepare(factory, module);
  progress("Ready");
}
// Map engine failures to the reasons native chDB reports to the CLI.
const failure = (operation, cause) =>
  new DatabaseError({
    operation,
    cause,
    reason: schemaReason(
      Number(/^Code: (\d+)\./.exec(cause?.message ?? "")?.[1]),
    ),
  });
export const connect = async () => {
  const session = await db.connect();
  await session.query("SET max_result_rows=1000, max_memory_usage=134217728");
  return session;
};
export const command = (sql, on = connection) =>
  Effect.tryPromise({
    try: () => on.query(sql),
    catch: (cause) => failure("command", cause),
  });
export const analysisEngine = (on = connection, failed = () => {}) => ({
  rows: (sql, bindings) =>
    Effect.tryPromise({
      try: () => rows(sql, bindings, "JSONEachRow", on),
      catch: (cause) => {
        failed(cause);
        return failure("rows", cause);
      },
    }),
});
// Run a declared CREATE TABLE as a Memory table. MergeTree needs threads that
// the single-threaded engine lacks. Replace only the top-level storage clause.
export const memory = Effect.fn("Sandbox.memory")(function* (sql) {
  const { head, tail } = yield* storageClause(sql);
  return head + "ENGINE = Memory" + tail;
});
// Split a CREATE TABLE around its top-level storage clause.
export const storageClause = Effect.fn("Sandbox.storage")(function* (sql) {
  const tokens = yield* editorTokens(sql);
  let depth = 0;
  const engine = tokens.find((t) => {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    return !depth && t.word && t.text.toUpperCase() === "ENGINE";
  });
  const end = tokens.findLast((t) => t.text !== ";");
  if (!engine) return yield* Effect.fail(Error("Expected ENGINE"));
  const bytes = Buffer.from(sql);
  return {
    head: bytes.toString("utf8", 0, engine.begin),
    storage: bytes.toString("utf8", engine.begin, end.end),
    tail: bytes.toString("utf8", end.end),
  };
});
export const historySteps = Effect.fn("Sandbox.steps")(function* (path, sql) {
  const statements = yield* migrationStatements(sql);
  const steps = [];
  for (const [i, statement] of statements.entries())
    steps.push({
      path:
        statements.length === 1
          ? path
          : path + "#" + String(i + 1).padStart(8, "0"),
      sql: statement,
      ...(yield* classifyMigration(statement)),
      digest: "",
    });
  return steps;
});
export const sandboxSql = (step) =>
  step.kind === "create" ? memory(step.sql) : Effect.succeed(step.sql);
export async function prepare(factory, module) {
  db = await createChdb(factory, module);
  connection = await connect();
  [{ version }] = await rows("SELECT version() AS version");
  for (const { path, sql } of seed)
    for (const step of await Effect.runPromise(historySteps(path, sql))) {
      await connection.query(await Effect.runPromise(sandboxSql(step)));
      history.push(step);
    }
  // The E2E migrations only populate events and boundaries.
  for (const insert of [
    "INSERT INTO activity VALUES (7, 101, '2026-12-01 09:00:00', 'signup'), (7, 101, '2026-12-01 09:05:00', 'purchase')",
    "INSERT INTO usage_events VALUES (42, 'api', '2026-12-01 09:00:00', 120, 0.0025, true), (42, 'worker', '2026-12-01 09:30:00', 32, 0.005, false)",
    "INSERT INTO spans VALUES ('ab12', 'api', 84, {'environment':'prod'}), ('cd34', 'worker', 560, {'environment':'prod'})",
  ])
    await connection.query(insert);
  await reload();
}
export async function reload() {
  tables.clear();
  for (const { name } of await rows("SHOW TABLES")) await refresh(name);
}
export async function describe(sql) {
  if ((await Effect.runPromise(migrationStatements(sql))).length !== 1)
    throw Error("Enter one SQL statement at a time.");
  const result = await Effect.runPromise(
    Effect.provideService(analyze(sql), AnalysisEngine, analysisEngine()),
  );
  const { text } = await Effect.runPromise(queryModule(sql, result));
  return {
    row: new Map(Object.entries(result.row)),
    params: new Map(Object.entries(result.params)),
    kind: result.kind,
    text,
  };
}
export async function run(sql, bindings) {
  const { kind, params } = await describe(sql);
  if (kind === "insert")
    throw Error(
      "Bulk inserts require the RowBinary client. Try a typed INSERT SELECT.",
    );
  const values = Object.fromEntries(
    [...params.keys()].map((k) => [k, bindings[k] ?? ""]),
  );
  const statement = inspectQuery(sql, Parser.parse(sql).ast);
  const data = await rows(statement.text, values, "JSONStringsEachRow");
  if (kind === "command") await refresh(statement.table);
  return kind === "command"
    ? { data, tables, updated: statement.table }
    : { data };
}
let checkpoint = 0,
  startedSql;
export async function batch(sql) {
  if (checkpoint >= 2) throw Error("Backfill already complete.");
  if (startedSql && startedSql !== sql)
    throw Error("Resume with the original SQL.");
  // Keep the bounds and destination fixed while allowing a different projection.
  const match = sql.match(
    /^\s*INSERT\s+INTO\s+event_history\s+SELECT\s+([\w,\s]+?)\s+FROM\s+events\s+WHERE\s+id\s*>=\s*\{from:UInt64\}\s+AND\s+id\s*<\s*\{to:UInt64\}\s*;?\s*$/i,
  );
  const fields = match?.[1].split(",").map((k) => k.trim()) || [];
  const source = new Map(tables.get("events").columns);
  if (
    !fields.includes("id") ||
    new Set(fields).size !== fields.length ||
    fields.some((k) => !source.has(k))
  )
    throw Error(
      "Select id and any other events columns. Keep the destination and ID range unchanged.",
    );
  if (!checkpoint) {
    if (tables.has("event_history"))
      throw Error("Reset the playground before starting another backfill.");
    await connection.query(
      "CREATE TABLE event_history (" +
        fields.map((k) => k + " " + source.get(k)).join(", ") +
        ") ENGINE = Memory",
    );
  }
  const from = checkpoint * 3 + 1;
  await rows(sql, { from, to: from + 3 });
  startedSql = sql;
  checkpoint++;
  await refresh("event_history");
  if (checkpoint === 2) {
    const projection = fields.join(", ");
    const expected = await rows(
      "SELECT " + projection + " FROM events WHERE id >= 1 AND id < 7",
      {},
      "JSONStringsEachRow",
    );
    const actual = await rows(
      "SELECT " + projection + " FROM event_history",
      {},
      "JSONStringsEachRow",
    );
    const sorted = (data) =>
      JSON.stringify(data.map((row) => JSON.stringify(row)).sort());
    if (sorted(actual) !== sorted(expected))
      return { tables, checkpoint, failed: true };
  }
  return { tables, checkpoint };
}

export function fields(map) {
  return [...map]
    .map(
      ([name, type]) =>
        JSON.stringify(name).replace(/^"(\w+)"$/, "$1") +
        ": " +
        typeOf(type) +
        ";",
    )
    .join(" ");
}
export function queryInfo(result) {
  const row = fields(result.row);
  return {
    row,
    params: fields(result.params),
    types: result.params,
    columns: result.row,
    rowTypes: new Map([...result.row].map(([name, t]) => [name, typeOf(t)])),
    paramTypes: new Map(
      [...result.params].map(([name, t]) => [name, typeOf(t)]),
    ),
    kind: result.kind,
    text: result.text,
  };
}
