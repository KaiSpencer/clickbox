import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
        { package: "@clickbox/mapper", options: { migrations: "schema" } },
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
