import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, expect } from "vitest";

function project() {
  const cwd = mkdtempSync(join(tmpdir(), "cb-workflow-"));
  const run = (args: string[], code = 0) => {
    const result = spawnSync(
      process.execPath,
      [resolve("packages/cli/dist/index.js"), ...args, "--json"],
      { cwd, encoding: "utf8", env: { ...process.env, CLICKBOX_URL: "" } },
    );
    expect(result.status, result.stderr + result.stdout).toBe(code);
    return JSON.parse(result.stdout);
  };
  return {
    cwd,
    run,
    write: (file: string, text: string) => writeFileSync(join(cwd, file), text),
    close: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

test("the same config drives schema generation, check, and query diagnostics offline", () => {
  const p = project();
  try {
    p.write(
      "clickbox.config.ts",
      'export default {migrations:"db/history",journal:"ops.migrations"} as const',
    );
    p.run(["migrate", "init"]);
    mkdirSync(join(p.cwd, "db/schema"));
    mkdirSync(join(p.cwd, "queries"));
    p.write(
      "db/schema/events.sql",
      "CREATE TABLE events (id UInt32) ENGINE=Memory;",
    );
    expect(p.run(["migrate", "check"], 1).error).toContain("generate");
    const { path } = p.run(["migrate", "generate", "initial"]);
    expect(path).toContain("db/history/");
    expect(p.run(["migrate", "check"]).replayed).toBe(1);
    p.write("queries/example.sql", "SELECT id FROM events");
    expect(p.run(["check"]).errors).toBe(0);
    p.write(
      "db/schema/events.sql",
      "CREATE TABLE events (new_id UInt32) ENGINE=Memory;",
    );
    expect(p.run(["migrate", "generate", "move"], 1).error).toContain(
      "--rename",
    );
    p.run(["migrate", "generate", "move", "--rename", "events.id=new_id"]);
    expect(p.run(["check"], 1).errors).toBe(1);
  } finally {
    p.close();
  }
});
test("rejects misconfigured journal names before creating any project files", () => {
  const p = project();
  try {
    p.write("clickbox.config.ts", 'export default {journal:"bad; statement"}');
    expect(p.run(["migrate", "init"], 1).error).toContain("config");
    expect(readdirSync(p.cwd)).toEqual(["clickbox.config.ts"]);
  } finally {
    p.close();
  }
});
test("local replication adaptation never rewrites committed SQL", () => {
  const p = project();
  try {
    const { path } = p.run(["migrate", "create", "replication"]);
    const ddl =
      "CREATE TABLE events (id UInt32) ENGINE=ReplicatedMergeTree('/events','{replica}') ORDER BY id;";
    writeFileSync(path, ddl);
    expect(p.run(["migrate", "check"]).adaptations[0]).toContain(
      "replication unverified",
    );
    expect(readFileSync(path, "utf8")).toBe(ddl);
  } finally {
    p.close();
  }
});
test.each([
  ["apply", "--preview"],
  ["apply", "--allow-destructive"],
  ["adopt", "--apply", "--table", "foo"],
  ["run", "--confirm", "token"],
])("rejects accidental option combinations %j", (...args) => {
  const p = project();
  try {
    expect(p.run(["migrate", ...args], 1).error).toContain("Unexpected");
  } finally {
    p.close();
  }
});

test("documents approvals and keeps explicit drop/add separate from rename", () => {
  const p = project();
  try {
    const { usage } = p.run(["migrate", "--help"]);
    for (const flag of [
      "--confirm",
      "--allow-destructive",
      "--preserve-history",
      "--no-rename",
    ])
      expect(usage).toContain(flag);
    expect(p.run(["migrate", "apply", "--dry-run"], 1).error).toContain(
      "--dry-run",
    );
    const { path } = p.run(["migrate", "create", "initial"]);
    writeFileSync(
      path,
      "CREATE TABLE events (id UInt32, label String) ENGINE=Memory;",
    );
    p.write("migrations/.DS_Store", "ignored");
    p.write("migrations/README.md", "notes");
    mkdirSync(join(p.cwd, "schema"));
    p.write(
      "schema/events.sql",
      "CREATE TABLE events (id UInt32, country String) ENGINE=Memory;",
    );
    const args = ["migrate", "generate", "replace", "--no-rename"];
    expect(p.run(args, 1).error).toContain("stored values");
    expect(p.run([...args, "--preview"]).sql).toEqual([
      "ALTER TABLE events DROP COLUMN label;",
      "ALTER TABLE events ADD COLUMN country String;",
    ]);
  } finally {
    p.close();
  }
});
