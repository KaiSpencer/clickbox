import { createChdb } from "./node_modules/chdb-wasm/dist/workers.js";
import factory from "/engine/chdb.mjs";
import { migrationStatements } from "../packages/core/src/lexer.ts";
import { Parser } from "../packages/core/src/wasm.ts";
import { analyze } from "../packages/analyzer/src/index.ts";
import { inspectQuery } from "../packages/analyzer/src/query.ts";
import { AnalysisEngine } from "../packages/core/src/index.ts";
import { queryModule } from "../packages/mapper/src/editor.ts";
import { changes } from "../packages/migrations/src/changes.ts";
import * as Effect from "effect/Effect";
import { seed, binary } from "./dist/worker-input.js";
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
export async function open() {
  progress("Loading ClickHouse…");
  await Parser.init({ url: new URL("./parser.wasm", import.meta.url) });
  const url = new URL("/engine/" + binary, import.meta.url);
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) throw Error("Failed to load chDB");
  let count = 0;
  const stream = response.body
    .pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          const prev = Math.floor(count / 1e6);
          count += chunk.length;
          if (Math.floor(count / 1e6) > prev)
            progress("Loading ClickHouse · " + Math.floor(count / 1e6) + " MB");
          controller.enqueue(chunk);
        },
      }),
    )
    .pipeThrough(new DecompressionStream("gzip"));
  const module = await WebAssembly.compileStreaming(
    new Response(stream, { headers: { "Content-Type": "application/wasm" } }),
  );
  progress("Starting ClickHouse…");
  const db = await createChdb(factory, module);
  connection = await db.connect();
  await connection.query(
    "SET max_result_rows=1000, max_memory_usage=134217728",
  );
  for (const statement of seed) await connection.query(statement);
  for (const { name } of await rows("SHOW TABLES")) await refresh(name);
  progress("Ready");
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
export async function migrate({ table, column, type, rename, apply }) {
  const current = tables.get(table);
  if (
    !current ||
    !/^[_a-z]\w*$/i.test(column) ||
    !["String", "UInt64", "Bool", "Date", "Nullable(String)"].includes(type)
  )
    throw Error("Choose a table and a valid column name.");
  const cols = new Map(current.columns);
  if (cols.has(column)) throw Error("Column already exists.");
  if (rename && !cols.has(rename)) throw Error("Select a column to rename.");
  const columns = rename
    ? current.columns.map(([k, v]) => [k === rename ? column : k, v])
    : [...current.columns, [column, type]];
  const snapshot = (columns) => ({
    name: table,
    engine: "Memory",
    sql: JSON.stringify(columns),
    columns,
  });
  const { sql } = await Effect.runPromise(
    changes([snapshot(current.columns)], [snapshot(columns)], {
      rename: rename ? [table + "." + rename + "=" + column] : [],
    }),
  );
  if (apply) {
    await connection.query(sql[0]);
    await refresh(table);
  }
  return { sql: sql[0], tables };
}
let checkpoint = 0;
export async function batch() {
  if (checkpoint >= 2) throw Error("Backfill already complete.");
  const from = checkpoint * 3 + 1;
  await connection.query(
    "CREATE TABLE IF NOT EXISTS event_history (id UInt64, workspace_id UInt64) ENGINE = Memory",
  );
  await rows(
    "INSERT INTO event_history SELECT id, workspace_id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
    { from, to: from + 3 },
  );
  checkpoint++;
  await refresh("event_history");
  return { tables, checkpoint };
}
