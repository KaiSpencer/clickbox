import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join, resolve } from "node:path";
import { capture } from "./process.ts";
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cb-workflow-" });
  const run = Effect.fn(function* (args: string[], code = 0) {
    const result = yield* capture(
      process.execPath,
      [resolve("packages/cli/dist/index.js"), ...args, "--json"],
      cwd,
      { CLICKBOX_URL: "" },
    );
    expect(result.status, result.stderr + result.stdout).toBe(code);
    return JSON.parse(result.stdout);
  });
  return {
    cwd,
    run,
    write: (file: string, text: string) =>
      fs.writeFileString(join(cwd, file), text),
  };
});

it.live(
  "the same config drives schema generation, check, and query diagnostics offline",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const p = yield* project;
      yield* p.write(
        "clickbox.config.ts",
        'export default {migrations:"db/history",journal:"ops.migrations"} as const',
      );
      yield* p.run(["migrate", "init"]);
      yield* fs.makeDirectory(join(p.cwd, "db/schema"));
      yield* fs.makeDirectory(join(p.cwd, "queries"));
      yield* p.write(
        "db/schema/events.sql",
        "CREATE TABLE events (id UInt32) ENGINE=Memory;",
      );
      expect((yield* p.run(["migrate", "check"], 1)).error).toContain(
        "generate",
      );
      const { path } = yield* p.run(["migrate", "generate", "initial"]);
      expect(path).toContain("db/history/");
      expect((yield* p.run(["migrate", "check"])).replayed).toBe(1);
      yield* p.write("queries/example.sql", "SELECT id FROM events");
      expect((yield* p.run(["check"])).errors).toBe(0);
      yield* p.write(
        "db/schema/events.sql",
        "CREATE TABLE events (new_id UInt32) ENGINE=Memory;",
      );
      expect(
        (yield* p.run(["migrate", "generate", "move"], 1)).error,
      ).toContain("--rename");
      yield* p.run([
        "migrate",
        "generate",
        "move",
        "--rename",
        "events.id=new_id",
      ]);
      expect((yield* p.run(["check"], 1)).errors).toBe(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.live(
  "rejects misconfigured journal names before creating any project files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const p = yield* project;
      yield* p.write(
        "clickbox.config.ts",
        'export default {journal:"bad; statement"}',
      );
      expect((yield* p.run(["migrate", "init"], 1)).error).toContain("config");
      expect(yield* fs.readDirectory(p.cwd)).toEqual(["clickbox.config.ts"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.live("local replication adaptation never rewrites committed SQL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const p = yield* project;
    const { path } = yield* p.run(["migrate", "create", "replication"]);
    const ddl =
      "CREATE TABLE events (id UInt32) ENGINE=ReplicatedMergeTree('/events','{replica}') ORDER BY id;";
    yield* fs.writeFileString(path, ddl);
    expect((yield* p.run(["migrate", "check"])).adaptations[0]).toContain(
      "replication unverified",
    );
    expect(yield* fs.readFileString(path)).toBe(ddl);
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.live.each([
  ["apply", "--preview"],
  ["apply", "--allow-destructive"],
  ["adopt", "--apply", "--table", "foo"],
  ["run", "--confirm", "token"],
])("rejects accidental option combinations %j", (args) =>
  Effect.gen(function* () {
    const p = yield* project;
    expect((yield* p.run(["migrate", ...args], 1)).error).toContain(
      "Unexpected",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "documents approvals and keeps explicit drop/add separate from rename",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const p = yield* project;
      const { usage } = yield* p.run(["migrate", "--help"]);
      for (const flag of [
        "--confirm",
        "--allow-destructive",
        "--preserve-history",
        "--no-rename",
      ])
        expect(usage).toContain(flag);
      expect(
        (yield* p.run(["migrate", "apply", "--dry-run"], 1)).error,
      ).toContain("--dry-run");
      const { path } = yield* p.run(["migrate", "create", "initial"]);
      yield* fs.writeFileString(
        path,
        "CREATE TABLE events (id UInt32, label String) ENGINE=Memory;",
      );
      yield* p.write("migrations/.DS_Store", "ignored");
      yield* p.write("migrations/README.md", "notes");
      yield* fs.makeDirectory(join(p.cwd, "schema"));
      yield* p.write(
        "schema/events.sql",
        "CREATE TABLE events (id UInt32, country String) ENGINE=Memory;",
      );
      const args = ["migrate", "generate", "replace", "--no-rename"];
      expect((yield* p.run(args, 1)).error).toContain("stored values");
      expect((yield* p.run([...args, "--preview"])).sql).toEqual([
        "ALTER TABLE events DROP COLUMN label;",
        "ALTER TABLE events ADD COLUMN country String;",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
