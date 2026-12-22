import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { engineModule, engineWasm, parserWasm } from "./src/build/assets.ts";
const { default: factory } = await import(engineModule);
import { demoInput, workerInputs } from "./src/build/inputs.ts";
import { output, planOptions } from "./src/playground/cli.js";
import { created, steps, view } from "./src/playground/job.js";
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
let worker;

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
        'export { Parser } from "../packages/core/src/wasm.ts";',
      ].join("\n"),
      resolveDir: site,
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    external: ["chdb", "@clickhouse/client"],
    plugins: [demoInput(inputs)],
    logLevel: "error",
  });
  worker = await import(outfile);
  const engine = engineWasm;
  await worker.Parser.init({
    bytes: readFileSync(parserWasm),
  });
  await worker.prepare(
    factory,
    await WebAssembly.compile(readFileSync(engine)),
  );
  worker.load(inputs.sample);
});
after(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("CLICKBOX_")),
);
// An `answer` runs the CLI as if a person were typing at a terminal.
function clickbox(args, cwd, answer) {
  const terminal = "data:text/javascript,process.stdin.isTTY=true";
  const node = answer === undefined ? [] : ["--import", terminal];
  const result = spawnSync(process.execPath, [...node, cli, ...args], {
    cwd,
    env: answer === undefined ? env : { ...env, CI: "" },
    input: answer === undefined ? undefined : answer + "\n",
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
    const { renames: _renames, ...refusal } = result.plan;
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
    const result = await worker.impact({ files });
    assertParity(result, oracle(files));
  });

for (const [change, tail] of [
  [
    "a setting",
    "ORDER BY (workspace_id, id)\nSETTINGS ttl_only_drop_parts = 1",
  ],
  [
    "a TTL",
    "ORDER BY (workspace_id, id)\nTTL toDateTime(id) + toIntervalYear(1)",
  ],
  ["a table comment", "ORDER BY (workspace_id, id)\ncomment 'raw events'"],
])
  test("CLI parity: " + change + " on an existing table", async () => {
    const path = "schema/events.sql";
    const files = {
      ...sample.files,
      [path]: sample.files[path].replace("ORDER BY (workspace_id, id)", tail),
    };
    assert.notEqual(files[path], sample.files[path]);
    const expected = oracle(files);
    assert.equal(expected.plan.sql.length, 1);
    assertParity(await worker.impact({ files }), expected);
  });

test("a view with REFRESH is refused before it reaches the engine", async () => {
  const files = {
    ...sample.files,
    "schema/scheduled.sql":
      "CREATE MATERIALIZED VIEW scheduled REFRESH EVERY 1 DAY APPEND TO events AS SELECT * FROM events",
  };
  const { error, diagnostics } = await worker.impact({ files });
  assert.match(error, /The playground cannot run a view with REFRESH/);
  assert.equal(diagnostics[0].file, "schema/scheduled.sql");
  assert.ok((await worker.impact({ files: sample.files })).plan);
});

test("CLI parity: a codec and a comment on an existing column", async () => {
  const path = "schema/events.sql";
  const files = {
    ...sample.files,
    [path]: sample.files[path].replace(
      /(\n\s*name \w+)/,
      "$1 COMMENT 'shown' CODEC(ZSTD(3))",
    ),
  };
  assert.notEqual(files[path], sample.files[path]);
  const expected = oracle(files);
  assert.equal(expected.plan.sql.length, 2);
  assertParity(await worker.impact({ files }), expected);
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
});

// The playground's terminal prints what the CLI prints, including the flags it
// asks for. Follow those flags until the CLI writes a file or refuses.
for (const id of [undefined, ...scenarios.map((s) => s.id)])
  test("terminal parity: " + (id ?? "baseline"), async () => {
    const files = id ? applyScenario(sample.files, id) : sample.files;
    const pending = [[]];
    while (pending.length) {
      const flags = pending.shift();
      const dir = scratch();
      writeProject(dir, { migrations: sample.migrations, files });
      const cli = clickbox(
        [
          "migrate",
          "generate",
          "change",
          ...flags.flatMap((f) => f.split(" ")),
        ],
        dir,
      );
      const shown = output(
        await worker.impact({ files, ...planOptions(flags) }),
        "change",
      );
      const label = flags.join(" ");
      assert.equal(cli.status, shown.error ? 1 : 0, label);
      // The sample has no .clickbox.json, so the CLI numbers its first file.
      const normal = (text) =>
        text
          .trimEnd()
          .replace(/^Created .*\/migrations\/\d{14}_/m, "Created ")
          .replace("001_migration.sql", "migration.sql");
      assert.equal(
        normal(shown.error ?? shown.text),
        normal(cli.stdout || cli.stderr),
        label,
      );
      if (shown.sql) {
        const [file] = globSync("migrations/*_change/*.sql", { cwd: dir });
        assert.equal(shown.sql, readFileSync(join(dir, file), "utf8"));
        const checked = clickbox(["check"], dir);
        assert.equal(
          shown.checked,
          (checked.stdout || checked.stderr).trimEnd(),
          label,
        );
      }
      for (const flag of shown.next ?? []) pending.push([...flags, flag]);
    }
  });

for (const answer of ["display_name", "nope", ""])
  test(
    "terminal parity: answering a rename with '" + answer + "'",
    async () => {
      const files = applyScenario(sample.files, "rename-name");
      const dir = scratch();
      writeProject(dir, { migrations: sample.migrations, files });
      const cli = clickbox(["migrate", "generate", "change"], dir, answer);
      const printed = cli.stdout + cli.stderr;
      const first = output(
        await worker.impact({ files, ...planOptions([]) }),
        "change",
      );
      assert.ok(printed.includes(first.ask.text), printed);
      const shown = answer
        ? output(
            await worker.impact({
              files,
              ...planOptions([]),
              rename: [first.ask.column + "=" + answer],
            }),
            "change",
          )
        : first;
      assert.equal(cli.status, shown.error ? 1 : 0);
      assert.ok(
        printed.includes(shown.error ?? shown.text.split("\nCreated ")[0]),
        printed,
      );
    },
  );

test("terminal parity: backfill create", () => {
  const dir = scratch();
  writeProject(dir, {
    files: sample.files,
    migrations: [
      ...sample.migrations,
      {
        path: "20261220100000_workspace_counts/migration.sql",
        sql:
          "CREATE TABLE workspace_counts (\n    workspace_id UInt64,\n    events UInt64\n) ENGINE = MergeTree ORDER BY workspace_id;\n\n" +
          view +
          ";\n",
      },
    ],
  });
  const cli = clickbox(["backfill", ...steps[0].args.split(" ")], dir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(
    cli.stdout
      .trimEnd()
      .replace(/^Created .*\/backfills/, "Created /app/backfills"),
    created("/app"),
  );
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
});

test("baseline has no changes", async () => {
  const result = await worker.impact({});
  assert.deepEqual(result.impact.summary, {
    changed: 0,
    broken: 0,
    fixed: 0,
    indeterminate: 0,
    views: 0,
  });
  assert.deepEqual(result.plan.sql, []);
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
