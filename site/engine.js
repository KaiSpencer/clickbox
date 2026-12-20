import { definition } from "../packages/clickbox/src/sql.ts";
import { createChdb } from "./node_modules/chdb-wasm/dist/workers.js";
import { typeOf } from "../packages/clickbox/src/sql.ts";
import { migrationStatements } from "../packages/core/src/lexer.ts";
import { Parser } from "../packages/core/src/wasm.ts";
import { analyze } from "../packages/analyzer/src/index.ts";
import { inspectQuery } from "../packages/analyzer/src/query.ts";
import { AnalysisEngine } from "../packages/core/src/index.ts";
import { queryModule } from "../packages/mapper/src/editor.ts";
import { changes } from "../packages/migrations/src/changes.ts";
import * as Effect from "effect/Effect";
import {
  runtimeFiles,
  runtimeFile,
  discardRuntimeFile,
} from "./runtime-cache.js";
import { seed } from "./dist/worker-input.js";
const progress = (status) => self.postMessage({ status });
export const tables = new Map();
let connection;
async function rows(sql, bindings = {}, format = "JSONEachRow") {
  for (const [key, value] of Object.entries(bindings)) {
    if (!/^\w+$/.test(key)) throw Error("Invalid parameter name");
    await connection.query(
      "SET param_" + key + "='" + String(value).replace(/[\\']/g, "\\$&") + "'",
    );
  }
  const r = await connection.query(sql, format);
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
export async function prepare(factory, module) {
  const db = await createChdb(factory, module);
  connection = await db.connect();
  await connection.query(
    "SET max_result_rows=1000, max_memory_usage=134217728",
  );
  for (const statement of seed) await connection.query(statement);
  // The E2E migrations only populate events and boundaries.
  for (const insert of [
    "INSERT INTO activity VALUES (7, 101, '2026-12-01 09:00:00', 'signup'), (7, 101, '2026-12-01 09:05:00', 'purchase')",
    "INSERT INTO usage_events VALUES (42, 'api', '2026-12-01 09:00:00', 120, 0.0025, true), (42, 'worker', '2026-12-01 09:30:00', 32, 0.005, false)",
    "INSERT INTO spans VALUES ('ab12', 'api', 84, {'environment':'prod'}), ('cd34', 'worker', 560, {'environment':'prod'})",
  ])
    await connection.query(insert);
  for (const { name } of await rows("SHOW TABLES")) await refresh(name);
}
const engine = {
  rows: (sql, bindings) => Effect.tryPromise(() => rows(sql, bindings)),
};
export async function describe(sql) {
  if ((await Effect.runPromise(migrationStatements(sql))).length !== 1)
    throw Error("Enter one SQL statement at a time.");
  const result = await Effect.runPromise(
    Effect.provideService(analyze(sql), AnalysisEngine, engine),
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
// Rebuild declarations from the parsed tree. Never execute pasted DDL.
function columnType(node) {
  if (node.type === "Literal") {
    const v = node.value.value;
    if (typeof v === "number") return String(v);
    if (typeof v === "string" && /^[\w/+:-]+$/.test(v)) return "'" + v + "'";
  }
  if (node.type !== "DataType" || !/^\w+$/.test(node.name))
    throw Error("Use a ClickHouse column type such as String or UInt64.");
  return (
    node.name +
    (node.arguments
      ? "(" + node.arguments.children.map(columnType).join(", ") + ")"
      : "")
  );
}
export async function migrate({ table, sql, preview }) {
  const current = tables.get(table);
  const { ast, error } = Parser.parse(sql);
  if (
    !current ||
    !ast ||
    ast.table !== table ||
    !ast.columns_list?.columns?.children ||
    (await Effect.runPromise(migrationStatements(sql))).length !== 1
  )
    throw Error(
      error?.message || "Edit the CREATE TABLE statement for " + table + ".",
    );
  const columns = ast.columns_list.columns.children.map((c) => {
    if (!/^[_a-z]\w*$/i.test(c.name) || !c.data_type)
      throw Error("Use simple column names and a type for each column.");
    const type = columnType(c.data_type);
    definition(type);
    return [c.name, type];
  });
  const ddl = (cols) =>
    "CREATE TABLE " +
    table +
    " (" +
    cols.map((c) => c.join(" ")).join(", ") +
    ")";
  if (JSON.stringify(ast) !== JSON.stringify(Parser.parse(ddl(columns)).ast))
    throw Error(
      "Only column additions and renames are supported. Leave other clauses unchanged.",
    );
  const before = new Map(current.columns),
    after = new Map(columns);
  if (after.size !== columns.length)
    throw Error("Each column needs a unique name.");
  const removed = current.columns.filter(([k]) => !after.has(k));
  const added = columns.filter(([k]) => !before.has(k));
  if (
    removed.length > 1 ||
    added.length !== 1 ||
    columns.some(([k, t]) => before.has(k) && before.get(k) !== t)
  )
    throw Error(
      "Add one column or rename one existing column without changing its type.",
    );
  const rename = removed.length
    ? [table + "." + removed[0][0] + "=" + added[0][0]]
    : [];
  const snapshot = (columns) => ({
    name: table,
    engine: "Memory",
    sql: ddl(columns) + " ENGINE = Memory",
    columns,
  });
  const result = await Effect.runPromise(
    changes([snapshot(current.columns)], [snapshot(columns)], { rename }),
  );
  const statement = result.sql[0];
  if (preview !== undefined) {
    if (preview !== statement)
      throw Error("The table changed. Generate the migration again.");
    await connection.query(statement);
    await refresh(table);
  }
  return { sql: statement, tables };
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
