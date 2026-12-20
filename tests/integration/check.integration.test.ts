import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, onTestFinished } from "vitest";

const cli = resolve("packages/cli/dist/index.js");
const badUrl = "http://default:secret@127.0.0.1:1";
function run(cwd: string, args: string[], url = badUrl) {
  const result = spawnSync(process.execPath, [cli, "check", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CLICKBOX_URL: url },
    timeout: 12000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stdout + result.stderr).not.toMatch(
    /secret|ECONNREFUSED|Caused by:/,
  );
  return result;
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "clickbox-check-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "queries"));
  mkdirSync(join(root, "migrations"));
  const schema = join(root, "migrations/20260101000000_example");
  mkdirSync(schema);
  writeFileSync(
    join(schema, "001_table.sql"),
    "CREATE TABLE events (id UInt64) ENGINE=Memory",
  );
  writeFileSync(join(root, "queries/a.sql"), "SELECT id FROM events");
  return root;
}
test("standalone checks ignore ambient credentials, deduplicate paths and collect failures", () => {
  const root = fixture();
  writeFileSync(join(root, "other.sql"), "DELETE FROM events");
  const ok = run(root, ["--json"]);
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout)).toEqual({
    version: 1,
    mode: "offline",
    project: null,
    checked: 1,
    errors: 0,
    diagnostics: [],
  });
  writeFileSync(join(root, "queries/b.sql"), "-- é\r\nSELECT )");
  const bad = run(root, ["--json", "queries", "other.sql", "queries/a.sql"]);
  expect(bad.status).toBe(1);
  expect(JSON.parse(bad.stdout)).toMatchObject({
    checked: 3,
    errors: 2,
    diagnostics: [
      { file: "other.sql", code: "CB1001" },
      { file: "queries/b.sql", range: { start: { line: 2, column: 8 } } },
    ],
  });
  const text = run(root, ["queries/b.sql"]);
  expect(text.stdout).toBe("");
  expect(text.stderr).toContain("queries/b.sql:2:8 error CB1001");
});
test("resolves inherited patterns, exclusions and custom migrations from a nested directory", () => {
  const root = fixture();
  writeFileSync(
    join(root, "base.json"),
    JSON.stringify({
      contentMappers: [
        { package: "clickbox-cli", options: { migrations: "schema" } },
      ],
      include: ["queries/**/*.sql"],
      exclude: ["queries/b.sql"],
      files: ["extra.sql"],
    }),
  );
  writeFileSync(join(root, "tsconfig.json"), '{"extends":"./base.json"}');
  writeFileSync(join(root, "queries/b.sql"), "DELETE FROM events");
  writeFileSync(join(root, "extra.sql"), "SELECT id FROM events");
  const dir = "schema/20260101000000_example";
  mkdirSync(join(root, dir), { recursive: true });
  const migration = dir + "/001_table.sql";
  writeFileSync(
    join(root, migration),
    "CREATE TABLE events (id UInt64) ENGINE=Memory",
  );
  const ok = run(join(root, "queries"), ["--offline", "--json"]);
  expect(JSON.parse(ok.stdout)).toMatchObject({ checked: 2, errors: 0 });
  writeFileSync(join(root, migration), "DROP TABLE events");
  const bad = run(root, ["--json"]);
  expect(bad.status).toBe(1);
  expect(JSON.parse(bad.stdout)).toMatchObject({
    checked: 0,
    errors: 1,
    diagnostics: [{ code: "CB2001", file: migration }],
  });
});
test("returns structured operational failures", () => {
  const root = fixture();
  for (const args of [
    ["--offline", "--live"],
    ["--bad"],
    ["missing.sql"],
    ["migrations"],
    ["--live"],
  ]) {
    const bad = run(root, [...args, "--json"], "");
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      checked: 0,
      errors: 1,
      diagnostics: [{ code: "CB3001" }],
    });
  }
  const offline = run(root, ["--live", "--json"]);
  expect(offline.status).toBe(2);
  expect(JSON.parse(offline.stdout)).toMatchObject({
    checked: 0,
    diagnostics: [{ code: "CB3002" }],
  });
  rmSync(join(root, "queries/a.sql"));
  expect(run(root, []).status).toBe(2);
});
test("reports the mapper rejection suite in file order", () => {
  const result = run(process.cwd(), [
    "-p",
    "e2e/tsconfig.rejections.json",
    "--json",
  ]);
  expect(result.status).toBe(1);
  const { checked, errors, diagnostics } = JSON.parse(result.stdout);
  expect(checked).toBeGreaterThanOrEqual(9);
  expect(errors).toBe(checked);
  const paths = diagnostics.map((d: { file: string }) => d.file);
  expect(paths).toEqual(paths.toSorted());
});

test("fresh CLI runs detect schema drift and recover after fixing the affected query", () => {
  const root = fixture();
  const check = (status: number) => {
    const result = run(root, ["--json"]);
    expect(result.status, result.stdout).toBe(status);
    return JSON.parse(result.stdout);
  };
  writeFileSync(
    join(root, "queries/count.sql"),
    "SELECT count() AS n FROM events",
  );
  expect(check(0)).toMatchObject({ checked: 2, errors: 0 });
  writeFileSync(
    join(root, "migrations/20260101000000_example/001_table.sql"),
    "CREATE TABLE events (event_id UInt64) ENGINE=Memory",
  );
  expect(check(1)).toMatchObject({
    checked: 2,
    errors: 1,
    diagnostics: [
      {
        file: "queries/a.sql",
        code: "CB1003",
        message: "UNKNOWN_IDENTIFIER",
      },
    ],
  });
  writeFileSync(
    join(root, "queries/a.sql"),
    "SELECT event_id AS id FROM events",
  );
  expect(check(0)).toMatchObject({ checked: 2, errors: 0, diagnostics: [] });
});

test("compares desired query, command, bulk and materialized view contracts offline", () => {
  const root = fixture();
  const ddl =
    "CREATE TABLE events (id UInt32) ENGINE=Memory; CREATE TABLE sink (id UInt32) ENGINE=Memory; CREATE MATERIALIZED VIEW mv TO sink AS SELECT id FROM events;";
  writeFileSync(
    join(root, "migrations/20260101000000_example/001_table.sql"),
    ddl,
  );
  mkdirSync(join(root, "schema"));
  const desired = join(root, "schema/tables.sql");
  writeFileSync(desired, ddl.replace("events (id UInt32", "events (id UInt64"));
  writeFileSync(
    join(root, "queries/b.sql"),
    "INSERT INTO events (id) FORMAT RowBinaryWithNamesAndTypes",
  );
  writeFileSync(
    join(root, "queries/c.sql"),
    "INSERT INTO events (id) SELECT {id:UInt32}",
  );
  const args = ["--source", "desired", "--compare", "history", "--json"];
  const result = run(root, args);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).impact).toMatchObject({
    summary: { changed: 2, broken: 1, views: 1 },
    contracts: [
      {
        before: { row: [{ ts: "number" }] },
        after: { row: [{ ts: "bigint" }] },
      },
      { after: { kind: "insert", row: [{ ts: "bigint" }] } },
      { after: { mismatch: { declared: "UInt32", expected: "UInt64" } } },
    ],
    views: [{ after: { review: ["id UInt64 → UInt32 destination"] } }],
  });
  writeFileSync(
    join(root, "queries/c.sql"),
    "INSERT INTO events (id) SELECT {id:UInt64}",
  );
  expect(run(root, args).status).toBe(0);
  expect(run(root, [...args, "--fail-on-change"]).status).toBe(1);
  writeFileSync(desired, "DROP TABLE events");
  expect(run(root, args).status).toBe(1);
  expect(run(root, ["--source", "history"]).status).toBe(1);
});

test("pins configured desired input, rejects incomplete inventories and respects external ownership", () => {
  const root = fixture();
  const schema = join(root, "schema");
  const external = join(root, "external");
  const ddl = "CREATE TABLE events (id UInt32) ENGINE=Memory";
  const config = join(root, "tsconfig.json");
  writeFileSync(
    config,
    JSON.stringify({
      contentMappers: [
        { package: "clickbox-cli", options: { source: "desired" } },
      ],
      include: ["queries/**/*.sql"],
    }),
  );
  const check = (...args: string[]) => run(root, ["--json", ...args]);
  expect(check().status).toBe(1);
  mkdirSync(schema);
  expect(check().status).toBe(1);
  mkdirSync(external);
  writeFileSync(join(external, "events.sql"), ddl);
  writeFileSync(join(schema, "events.sql"), ddl);
  expect(check().stdout).toContain("Cannot write to an external table");
  expect(check("--source", "history").status).toBe(1);
  rmSync(join(external, "events.sql"));
  expect(check().status).toBe(0);
  writeFileSync(join(schema, "duplicate.sql"), ddl);
  expect(check().stdout).toContain("Duplicate definition");
  expect(check("--source", "history").status).toBe(0);
  expect(check("--source", "desired", "--live").status).toBe(2);
  expect(check("--source", "history", "--compare", "live").status).toBe(2);
  expect(check("--fail-on-change").status).toBe(2);
  writeFileSync(
    config,
    JSON.stringify({
      contentMappers: [
        { package: "clickbox-cli", options: { source: "desire" } },
      ],
    }),
  );
  expect(check("queries").stdout).toContain("options.source");
});

test("fails on a view it cannot describe only when the change reaches it", () => {
  const root = fixture();
  const ddl = (events: string, other: string) =>
    `CREATE TABLE events (${events}) ENGINE=MergeTree ORDER BY id; CREATE TABLE sink (n UInt64) ENGINE=MergeTree ORDER BY n; CREATE MATERIALIZED VIEW mv TO sink AS SELECT n FROM events; CREATE TABLE other (id ${other}) ENGINE=Memory;`;
  const columns = "id UInt64, n SimpleAggregateFunction(sum, UInt64)";
  writeFileSync(
    join(root, "migrations/20260101000000_example/001_table.sql"),
    ddl(columns, "UInt32"),
  );
  mkdirSync(join(root, "schema"));
  const check = (events: string, other: string, ...args: string[]) => {
    writeFileSync(join(root, "schema/tables.sql"), ddl(events, other));
    return run(root, ["--source", "desired", "--compare", "history", ...args]);
  };
  for (const other of ["UInt32", "UInt64"]) {
    const untouched = check(columns, other, "--json");
    expect(untouched.status, untouched.stdout).toBe(0);
    expect(JSON.parse(untouched.stdout)).toMatchObject({
      errors: 0,
      diagnostics: [],
      impact: { limitations: [] },
    });
  }
  const message =
    "Cannot describe view mv. Review its destination columns manually.";
  const reached = check(columns + ", extra String", "UInt32", "--json");
  expect(reached.status).toBe(2);
  expect(JSON.parse(reached.stdout)).toMatchObject({
    errors: 1,
    diagnostics: [{ code: "CB3002", message, severity: "error" }],
    impact: { limitations: [message], views: [{ name: "mv" }] },
  });
  const text = check(columns + ", extra String", "UInt32");
  expect(text.status).toBe(2);
  expect(text.stderr.split(message)).toHaveLength(2);
  expect(text.stderr).toContain("1 error, 1 file checked (offline)");
});

test("explains a rejected live URL without repeating it", () => {
  const root = fixture();
  const live = (url: string) => run(root, ["--live", "--json"], url);
  const rejected = live(badUrl + "/db?request_timout=secret");
  expect(rejected.status).toBe(2);
  expect(JSON.parse(rejected.stdout).diagnostics).toMatchObject([
    {
      code: "CB3002",
      message:
        "Cannot use CLICKBOX_URL. Unknown CLICKBOX_URL parameters: request_timout.",
    },
  ]);
  expect(JSON.parse(live(badUrl).stdout).diagnostics).toMatchObject([
    { code: "CB3002", message: "Could not connect to ClickHouse" },
  ]);
});

test("refuses a saved schema when the migrations directory is named schema", () => {
  const root = fixture();
  renameSync(join(root, "migrations"), join(root, "schema"));
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      contentMappers: [
        { package: "clickbox-cli", options: { migrations: "schema" } },
      ],
      include: ["queries/**/*.sql"],
    }),
  );
  expect(run(root, ["--json"]).status).toBe(0);
  const desired = run(root, ["--source", "desired", "--json"]);
  expect(desired.status).toBe(1);
  expect(desired.stdout).toContain(
    "The migrations directory cannot be named schema",
  );
});

test("labels local replication adaptations without exposing Keeper arguments", () => {
  const root = fixture();
  mkdirSync(join(root, "schema"));
  writeFileSync(
    join(root, "schema/events.sql"),
    "CREATE TABLE events (id UInt64) ENGINE=ReplicatedMergeTree('/private-path','{replica}') ORDER BY id",
  );
  const result = run(root, [
    "--source",
    "desired",
    "--compare",
    "history",
    "--json",
  ]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).impact.columnsOnly).toEqual(["events"]);
  expect(result.stdout).not.toContain("private-path");
});
