// Pins the chdb-wasm (st bundle) behaviours the schema impact preview relies on
// to class each migration statement as Executable or Preview only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createChdb } from "./node_modules/chdb-wasm/dist/workers.js";
import factory from "./node_modules/chdb-wasm/dist/st/chdb.mjs";

const dist = new URL("node_modules/chdb-wasm/dist/", import.meta.url);
const bundle = new URL("st/", dist);
const wasm = await WebAssembly.compile(
  readFileSync(new URL("chdb.wasm", bundle)),
);
const db = await createChdb(factory, wasm);
const connection = await db.connect();
const run = (sql, c = connection) => c.query(sql);
const rows = async (sql, c = connection) =>
  (await c.query(sql, "JSONEachRow"))
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const values = async (sql, c) => (await rows(sql, c)).map(Object.values);
const memory = (name, columns) =>
  run(`CREATE TABLE ${name} (${columns}) ENGINE = Memory`);

test("engine is ClickHouse 26.5.1.1", async () => {
  assert.deepEqual(await rows("SELECT version() AS v"), [{ v: "26.5.1.1" }]);
});

test("MergeTree cannot be created (adapted to Memory)", async () => {
  await assert.rejects(
    run("CREATE TABLE merge_tree (a UInt8) ENGINE = MergeTree ORDER BY a"),
    /Code: 439\..*CANNOT_SCHEDULE_TASK/,
  );
  assert.deepEqual(await rows("EXISTS TABLE merge_tree"), [{ result: 0 }]);
});

test("CREATE DATABASE without an engine aborts and locks it; ENGINE = Memory works", async () => {
  // The abort poisons the engine, so it runs in its own process.
  const script = `
    import { readFileSync } from "node:fs";
    import { createChdb } from "${new URL("workers.js", dist)}";
    import factory from "${new URL("chdb.mjs", bundle)}";
    const wasm = await WebAssembly.compile(readFileSync(new URL("${new URL("chdb.wasm", bundle)}")));
    const c = await (await createChdb(factory, wasm)).connect();
    const q = (sql) => c.query(sql, "JSONEachRow").then((r) => r.text().trim(), (e) => "error: " + e.message);
    const out = {};
    for (const sql of [
      "CREATE DATABASE memory_db ENGINE = Memory",
      "CREATE TABLE memory_db.t (a UInt8) ENGINE = Memory",
      "CREATE DATABASE plain_db",
      "SELECT engine FROM system.databases WHERE name = 'plain_db'",
      "CREATE TABLE plain_db.t (a UInt8) ENGINE = Memory",
    ]) out[sql] = await q(sql);
    console.log(JSON.stringify(out));
  `;
  const { stdout, stderr } = await new Promise((resolve, reject) =>
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 30_000 },
      (error, stdout, stderr) =>
        error ? reject(error) : resolve({ stdout, stderr }),
    ),
  );
  assert.match(stderr, /^Aborted\(\)$/m);
  assert.deepEqual(JSON.parse(stdout), {
    "CREATE DATABASE memory_db ENGINE = Memory": "",
    "CREATE TABLE memory_db.t (a UInt8) ENGINE = Memory": "",
    "CREATE DATABASE plain_db": "error: unreachable",
    "SELECT engine FROM system.databases WHERE name = 'plain_db'":
      '{"engine":"Atomic"}',
    "CREATE TABLE plain_db.t (a UInt8) ENGINE = Memory":
      "error: Code: 159. DB::Exception: Unable to acquire the database lock of plain_db after 1000 ms. (TIMEOUT_EXCEEDED)",
  });
});

test("ADD COLUMN without a default fills existing rows with the type default (executable)", async () => {
  await memory("add_plain", "id UInt8");
  await run("INSERT INTO add_plain VALUES (1)");
  await run("ALTER TABLE add_plain ADD COLUMN s String, ADD COLUMN n UInt16");
  assert.deepEqual(await rows("SELECT * FROM add_plain"), [
    { id: 1, s: "", n: 0 },
  ]);
});

test("ADD COLUMN with a DEFAULT skips existing rows (preview only)", async () => {
  await memory("add_default", "id UInt8");
  await run("INSERT INTO add_default VALUES (1)");
  await run(
    "ALTER TABLE add_default ADD COLUMN country String DEFAULT 'GB', ADD COLUMN n UInt16 DEFAULT 5",
  );
  await run("INSERT INTO add_default (id) VALUES (2)");
  assert.deepEqual(await rows("SELECT * FROM add_default ORDER BY id"), [
    { id: 1, country: "", n: 0 },
    { id: 2, country: "GB", n: 5 },
  ]);
});

test("MODIFY COLUMN DEFAULT and REMOVE DEFAULT only affect later inserts (preview only)", async () => {
  await memory("modify_default", "id UInt8, n UInt16 DEFAULT 5");
  await run("INSERT INTO modify_default (id) VALUES (1)");
  await run("ALTER TABLE modify_default MODIFY COLUMN n DEFAULT 7");
  await run("INSERT INTO modify_default (id) VALUES (2)");
  await run("ALTER TABLE modify_default MODIFY COLUMN n REMOVE DEFAULT");
  await run("INSERT INTO modify_default (id) VALUES (3)");
  assert.deepEqual(
    await values("SELECT id, n FROM modify_default ORDER BY id"),
    [
      [1, 5],
      [2, 7],
      [3, 0],
    ],
  );
});

test("MODIFY COLUMN UInt32 to UInt64 keeps values without a rewrite (executable)", async () => {
  await memory("widen", "id UInt8, v UInt32");
  await run("INSERT INTO widen VALUES (1, 4294967295), (2, 7)");
  await run("ALTER TABLE widen MODIFY COLUMN v UInt64");
  await run("INSERT INTO widen VALUES (3, 9007199254740993)");
  assert.deepEqual(
    await values("SELECT id, toString(v) FROM widen ORDER BY id"),
    [
      [1, "4294967295"],
      [2, "7"],
      [3, "9007199254740993"],
    ],
  );
  assert.deepEqual(
    await rows(
      "SELECT type FROM system.columns WHERE table = 'widen' AND name = 'v'",
    ),
    [{ type: "UInt64" }],
  );
  assert.deepEqual(await rows("SELECT * FROM system.mutations"), []);
});

test("MODIFY COLUMN narrowing wraps silently (never generated)", async () => {
  await memory("narrow", "v UInt64");
  await run("INSERT INTO narrow VALUES (9007199254740993)");
  await run("ALTER TABLE narrow MODIFY COLUMN v UInt8");
  assert.deepEqual(await rows("SELECT v FROM narrow"), [{ v: 1 }]);
});

test("MODIFY COLUMN String to UInt64 is accepted and breaks reads (never generated)", async () => {
  await memory("retype", "id UInt8, s String");
  await run("INSERT INTO retype VALUES (1, 'abc')");
  await run("ALTER TABLE retype MODIFY COLUMN s UInt64");
  await assert.rejects(run("SELECT * FROM retype"), /CANNOT_PARSE_TEXT/);
});

test("RENAME COLUMN loses existing values until renamed back (preview only)", async () => {
  await memory("rename_column", "id UInt8, name String");
  await run("INSERT INTO rename_column VALUES (1, 'a')");
  await run("ALTER TABLE rename_column RENAME COLUMN name TO display_name");
  await run("INSERT INTO rename_column VALUES (2, 'b')");
  assert.deepEqual(
    await values("SELECT id, display_name FROM rename_column ORDER BY id"),
    [
      [1, ""],
      [2, "b"],
    ],
  );
  await run("ALTER TABLE rename_column RENAME COLUMN display_name TO name");
  assert.deepEqual(
    await values("SELECT id, name FROM rename_column ORDER BY id"),
    [
      [1, "a"],
      [2, ""],
    ],
  );
});

test("DROP COLUMN values reappear when the name is re-added, cast to the new type (preview only)", async () => {
  await memory("drop_column", "id UInt8, v UInt64");
  await run("INSERT INTO drop_column VALUES (1, 42)");
  await run("ALTER TABLE drop_column DROP COLUMN v");
  assert.deepEqual(await rows("SELECT * FROM drop_column"), [{ id: 1 }]);
  await run("ALTER TABLE drop_column ADD COLUMN v String");
  assert.deepEqual(await rows("SELECT * FROM drop_column"), [
    { id: 1, v: "42" },
  ]);
});

test("RENAME TABLE keeps rows and DROP TABLE removes the table (executable)", async () => {
  await memory("rename_from", "id UInt8");
  await run("INSERT INTO rename_from VALUES (1), (2)");
  await run("RENAME TABLE rename_from TO rename_to");
  assert.deepEqual(await values("SELECT id FROM rename_to ORDER BY id"), [
    [1],
    [2],
  ]);
  assert.deepEqual(await rows("EXISTS TABLE rename_from"), [{ result: 0 }]);
  await run("DROP TABLE rename_to");
  assert.deepEqual(await rows("EXISTS TABLE rename_to"), [{ result: 0 }]);
});

test("materialized view TO a table can be created and dropped and pushes on insert (executable)", async () => {
  await memory("mv_source", "id UInt8, units UInt64");
  await memory("mv_target", "id UInt8, units UInt64");
  await run(
    "CREATE MATERIALIZED VIEW mv_push TO mv_target AS SELECT id, units FROM mv_source",
  );
  await run("INSERT INTO mv_source VALUES (1, 10)");
  assert.deepEqual(await values("SELECT id, units FROM mv_target"), [[1, 10]]);
  await run("DROP VIEW mv_push");
  await run("INSERT INTO mv_source VALUES (2, 20)");
  assert.deepEqual(await values("SELECT id FROM mv_target"), [[1]]);
  assert.deepEqual(await rows("EXISTS TABLE mv_push"), [{ result: 0 }]);
});

test("materialized view source ALTERs are unchecked and break the next insert (preview only)", async () => {
  await memory("mv_alter_source", "id UInt8, units UInt64");
  await memory("mv_alter_target", "id UInt8, units UInt64");
  await run(
    "CREATE MATERIALIZED VIEW mv_alter TO mv_alter_target AS SELECT id, units FROM mv_alter_source",
  );
  await run("ALTER TABLE mv_alter_source RENAME COLUMN units TO amount");
  await assert.rejects(
    run("INSERT INTO mv_alter_source VALUES (1, 10)"),
    /identifier `units`.*while pushing to view default\.mv_alter\. \(UNKNOWN_IDENTIFIER\)/,
  );
});

test("materialized view pushing UInt64 into UInt32 wraps silently", async () => {
  await memory("mv_wrap_source", "units UInt64");
  await memory("mv_wrap_target", "units UInt32");
  await run(
    "CREATE MATERIALIZED VIEW mv_wrap TO mv_wrap_target AS SELECT units FROM mv_wrap_source",
  );
  await run("INSERT INTO mv_wrap_source VALUES (5000000000)");
  assert.deepEqual(await rows("SELECT units FROM mv_wrap_target"), [
    { units: 705032704 },
  ]);
});

test("a second connection has its own database, params and settings but shares tables", async () => {
  const second = await db.connect();
  try {
    await run("CREATE DATABASE connection_db ENGINE = Memory");
    await run("USE connection_db", second);
    await run("SET param_who = 'second', max_result_rows = 7", second);
    await run("SET param_who = 'first'");
    await run("CREATE TABLE shared (id UInt8) ENGINE = Memory", second);
    await run("INSERT INTO connection_db.shared VALUES (1)");
    assert.deepEqual(await rows("SELECT currentDatabase() AS d"), [
      { d: "default" },
    ]);
    assert.deepEqual(await rows("SELECT currentDatabase() AS d", second), [
      { d: "connection_db" },
    ]);
    assert.deepEqual(await rows("SELECT {who:String} AS w"), [{ w: "first" }]);
    assert.deepEqual(await rows("SELECT {who:String} AS w", second), [
      { w: "second" },
    ]);
    assert.deepEqual(
      await values("SELECT getSetting('max_result_rows')", second),
      [[7]],
    );
    assert.notDeepEqual(await values("SELECT getSetting('max_result_rows')"), [
      [7],
    ]);
    assert.deepEqual(await rows("SELECT id FROM shared", second), [{ id: 1 }]);
  } finally {
    await second.close();
  }
});

test("a Memory scratch database can be dropped and rebuilt repeatedly", async () => {
  for (let round = 1; round <= 3; round++) {
    await run("DROP DATABASE IF EXISTS candidate");
    await run("CREATE DATABASE candidate ENGINE = Memory");
    for (const name of ["a", "b", "c", "d", "e"])
      await memory("candidate." + name, "id UInt8");
    await run(
      "CREATE MATERIALIZED VIEW candidate.v TO candidate.b AS SELECT id FROM candidate.a",
    );
    await run(`INSERT INTO candidate.a VALUES (${round})`);
    assert.deepEqual(await rows("SELECT id FROM candidate.b"), [{ id: round }]);
    assert.deepEqual(
      await rows(
        "SELECT count() AS n FROM system.tables WHERE database = 'candidate'",
      ),
      [{ n: 6 }],
    );
  }
  await run("DROP DATABASE candidate");
  assert.deepEqual(await rows("EXISTS DATABASE candidate"), [{ result: 0 }]);
});
