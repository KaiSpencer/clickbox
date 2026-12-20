import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import factory from "./node_modules/chdb-wasm/dist/st/chdb.mjs";
import { demoInput, parserPackage, workerInputs } from "./inputs.mjs";
import { sampleProject, writeProject } from "./sample/project.mjs";
import { applyScenario, scenarios } from "./sample/scenarios.mjs";

const site = fileURLToPath(new URL("./", import.meta.url));
const cli = join(site, "../packages/cli/dist/index.js");
const sample = sampleProject();
const temporary = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "clickbox-impact-"));
  temporary.push(dir);
  return dir;
};
let worker, checker;

// Bundle the worker modules as the hosted build does and run them on
// chDB-WASM in Node.
before(async () => {
  const inputs = workerInputs();
  const outfile = join(scratch(), "worker.mjs");
  await build({
    stdin: {
      contents: [
        'export * from "./engine.js";',
        'export * from "./impact.js";',
        'export * from "./typescript.js";',
        'export { Parser } from "../packages/core/src/wasm.ts";',
        'export { lib, query } from "./dist/worker-input.js";',
      ].join("\n"),
      resolveDir: site,
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    external: ["chdb", "@clickhouse/client"],
    plugins: [
      demoInput(inputs),
      {
        name: "typescript",
        // Load the site's TypeScript from its package rather than bundling it.
        setup: (b) =>
          b.onResolve({ filter: /^typescript$/ }, () => ({
            path: join(site, "node_modules/typescript/lib/typescript.js"),
            external: true,
          })),
      },
    ],
    logLevel: "error",
  });
  worker = await import(outfile);
  const engine = join(site, "node_modules/chdb-wasm/dist/st/chdb.wasm");
  await worker.Parser.init({
    bytes: readFileSync(join(site, parserPackage, "wasm/parser.wasm")),
  });
  await worker.prepare(
    factory,
    await WebAssembly.compile(readFileSync(engine)),
  );
  worker.load(inputs.sample);
  checker = worker.typeChecker(worker.lib, worker.query);
});
after(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("CLICKBOX_")),
);
function clickbox(args, cwd) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
// The CLI on native chDB is the oracle for every scenario.
function oracle(files, generate = []) {
  const dir = scratch();
  writeProject(dir, { migrations: sample.migrations, files });
  const check = ["check", "-p", dir, "--source", "desired"];
  const text = clickbox([...check, "--compare", "history"], dir);
  return {
    report: JSON.parse(
      clickbox([...check, "--compare", "history", "--json"], dir).stdout,
    ),
    text: (text.stdout || text.stderr).trimEnd(),
    plan: JSON.parse(
      clickbox(
        [
          "migrate",
          "generate",
          "preview",
          join(dir, "migrations"),
          "--preview",
          "--json",
          ...generate,
        ],
        dir,
      ).stdout,
    ),
  };
}
const planFields = (changes) =>
  changes.map(
    ({
      kind,
      target,
      sql,
      column,
      to,
      compatibility,
      dataImpact,
      approval,
    }) => ({
      kind,
      target,
      sql,
      column,
      to,
      compatibility,
      dataImpact,
      approval,
    }),
  );
function assertParity(result, expected) {
  assert.deepEqual(result.report, expected.report);
  assert.equal(result.text, expected.text);
  if (!expected.report.impact) {
    // The saved schema was rejected before any plan exists.
    assert.equal(result.plan, undefined);
    assert.ok(result.error);
    assert.ok(expected.plan.error);
    return;
  }
  if (expected.plan.error) {
    const { renames, ...refusal } = result.plan;
    assert.deepEqual(refusal, expected.plan);
    return;
  }
  for (const key of ["sql", "risks", "destructive", "rewrite"])
    assert.deepEqual(result.plan[key], expected.plan[key], key);
  assert.deepEqual(
    planFields(result.plan.changes),
    planFields(expected.plan.changes),
  );
}

for (const id of [undefined, ...scenarios.map((s) => s.id)])
  test("CLI parity: " + (id ?? "baseline"), async () => {
    const files = id ? applyScenario(sample.files, id) : sample.files;
    const result = await worker.impact({ files }, checker.callers);
    assertParity(result, oracle(files));
  });

test("CLI parity: a chosen rename", async () => {
  const files = applyScenario(sample.files, "rename-name");
  const rename = ["events.name=display_name"];
  const offered = await worker.impact({ files });
  assert.deepEqual(offered.plan.renames, [
    { column: "events.name", candidates: ["display_name"] },
  ]);
  const result = await worker.impact({ files, rename });
  assertParity(result, oracle(files, ["--rename", rename[0]]));
  assert.equal(result.plan.changes[0].sandbox.class, "Preview only");
});

// Documented limit: the browser cannot run MergeTree, so a new table keeps its
// declared storage clause. Native ClickHouse stores the server's default
// settings with it. The impact is identical.
test("a new table keeps its declared storage clause", async () => {
  const files = {
    ...sample.files,
    "schema/regions.sql":
      "CREATE TABLE regions (\n    id UInt64,\n    name String\n) ENGINE = MergeTree ORDER BY id\n",
  };
  const result = await worker.impact({ files });
  const expected = oracle(files);
  assert.deepEqual(result.report, expected.report);
  assert.deepEqual(expected.plan.sql, [
    "CREATE TABLE regions (`id` UInt64, `name` String) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192;",
  ]);
  assert.deepEqual(result.plan.sql, [
    "CREATE TABLE regions (`id` UInt64, `name` String) ENGINE = MergeTree ORDER BY id;",
  ]);
  assert.equal(result.plan.changes[0].sandbox.class, "Executable");
});

test("baseline has no changes and every caller type-checks", async () => {
  const result = await worker.impact({}, checker.callers);
  assert.deepEqual(result.impact.summary, {
    changed: 0,
    broken: 0,
    fixed: 0,
    indeterminate: 0,
    views: 0,
  });
  assert.deepEqual(result.plan.sql, []);
  const callers = Object.values(result.callers);
  assert.equal(callers.length, 14);
  for (const caller of callers) assert.deepEqual(caller.diagnostics, []);
});

test("callers follow the guided example", async () => {
  const errors = async (id) => {
    const files = applyScenario(sample.files, id);
    const { callers } = await worker.impact({ files }, checker.callers);
    return Object.fromEntries(
      Object.entries(callers)
        .filter(([, c]) => c.skipped || c.diagnostics.length)
        .map(([path, c]) => [path, c.skipped ?? c.diagnostics[0].text]),
    );
  };
  const widened = await errors("widen-duration");
  assert.deepEqual(Object.keys(widened), [
    "commands/import-spans.ts",
    "commands/record-span.ts",
  ]);
  assert.match(widened["commands/import-spans.ts"], /number.*bigint/);
  assert.match(widened["commands/record-span.ts"], /no valid contract/);
  const bound = await errors("repair-binding");
  assert.match(bound["commands/record-span.ts"], /number.*bigint/);
  assert.deepEqual(await errors("repair-callers"), {});
});

test("a rejected schema or request returns an error, never a result", async () => {
  const files = applyScenario(sample.files, "syntax-error");
  const result = await worker.impact({ files });
  assert.ok(result.error);
  assert.equal(result.impact, undefined);
  assert.equal(result.plan, undefined);
  const [diagnostic] = result.diagnostics;
  assert.equal(diagnostic.file, "schema/spans.sql");
  assert.equal(
    Buffer.from(files["schema/spans.sql"])
      .subarray(diagnostic.span.start)
      .toString()
      .slice(0, 10),
    "attributes",
  );
  await assert.rejects(
    worker.impact({ files: { "../escape.sql": "SELECT 1" } }),
    /Unsupported project file/,
  );
});

const names = async () =>
  (await worker.rows("SELECT id, name FROM events ORDER BY id")).map(
    (r) => r.id + ":" + r.name,
  );

test("apply never runs a preview-only statement", async () => {
  const files = applyScenario(sample.files, "rename-name");
  const rename = ["events.name=display_name"];
  const rows = await names();
  assert.equal(rows.length, 6);
  const { plan } = await worker.impact({ files, rename });
  await assert.rejects(
    worker.apply({ files, rename, sql: plan.sql }),
    /Preview only/,
  );
  assert.deepEqual(await names(), rows);
  const columns = await worker.rows("DESCRIBE TABLE events");
  assert.ok(columns.some((c) => c.name === "name"));
});

test("apply runs the widening and the contract follows", async () => {
  const files = applyScenario(sample.files, "widen-duration");
  const { plan } = await worker.impact({ files });
  await assert.rejects(
    worker.apply({ files, sql: ["ALTER TABLE spans DROP COLUMN service;"] }),
    /schema changed/,
  );
  const result = await worker.apply({ files, sql: plan.sql });
  assert.deepEqual(result.applied, plan.sql);
  assert.equal(result.impact.summary.changed, 0);
  const slow = result.impact.contracts.find((c) =>
    c.file.endsWith("slow-traces.sql"),
  );
  assert.deepEqual(
    slow.after.row.find((f) => f.name === "slowest_ms"),
    { name: "slowest_ms", sql: "UInt64", ts: "bigint" },
  );
  assert.deepEqual(
    (
      await worker.rows(
        "SELECT toTypeName(duration_ms) AS t, duration_ms AS d FROM spans ORDER BY d",
      )
    ).map((r) => r.t + ":" + r.d),
    ["UInt64:84", "UInt64:560"],
  );
});

test("a failed apply says how many statements ran", async () => {
  // A table outside the history makes the sandbox differ from the replay.
  await (
    await worker.connect()
  ).query("CREATE TABLE clash (id UInt64) ENGINE = Memory");
  const create = (name) =>
    "CREATE TABLE " + name + " (id UInt64) ENGINE = MergeTree ORDER BY id;\n";
  const files = {
    "schema/ahead.sql": create("ahead"),
    "schema/clash.sql": create("clash"),
  };
  const { plan } = await worker.impact({ files });
  assert.equal(plan.sql.length, 2);
  const failing = plan.sql.findIndex((sql) => sql.includes("clash"));
  await assert.rejects(
    worker.apply({ files, sql: plan.sql }),
    failing
      ? /Statement 2 of 2 failed after 1 ran\. /
      : /Statement 1 of 2 failed and nothing ran\. /,
  );
  const names = (await worker.rows("SHOW TABLES")).map((r) => r.name);
  assert.equal(names.includes("ahead"), failing === 1);
  assert.equal(worker.tables.has("ahead"), failing === 1);
});
