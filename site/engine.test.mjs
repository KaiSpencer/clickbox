// Pins the chdb-wasm (st bundle) behaviours the migration preview relies on.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
const dist = new URL("./", import.meta.resolve("chdb-wasm"));
const { createChdb } = await import(new URL("workers.js", dist));
const { default: factory } = await import(new URL("st/chdb.mjs", dist));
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
