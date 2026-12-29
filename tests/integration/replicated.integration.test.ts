import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join, resolve } from "node:path";
import { capture } from "./process.ts";

const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "cb-replicated-" });
  const run = Effect.fn(function* (args: string, code = 0) {
    const result = yield* capture(
      process.execPath,
      [resolve("packages/cli/dist/index.js"), ...args.split(" "), "--json"],
      cwd,
      { CLICKBOX_URL: "" },
    );
    expect(result.status, result.stderr + result.stdout).toBe(code);
    return JSON.parse(result.stdout);
  });
  yield* run("migrate init");
  yield* fs.makeDirectory(join(cwd, "schema"));
  yield* fs.makeDirectory(join(cwd, "external"));
  return {
    run,
    save: (name: string, text: string) =>
      fs.writeFileString(join(cwd, "schema", name + ".sql"), text),
    edit: Effect.fnUntraced(function* (name: string, from: string, to: string) {
      const file = join(cwd, "schema", name + ".sql");
      const text = yield* fs.readFileString(file);
      expect(text).toContain(from);
      yield* fs.writeFileString(file, text.replace(from, to));
    }),
  };
});
const events = (engine: string) =>
  `CREATE TABLE events (id UInt64, n UInt32) ENGINE = ${engine} ORDER BY id;`;

it.live("generates and checks migrations for replicated tables", () =>
  Effect.gen(function* () {
    const { run, save, edit } = yield* project;
    yield* save("events", events("ReplicatedMergeTree"));
    yield* save(
      "totals",
      "CREATE TABLE totals (id UInt64, n UInt64) ENGINE = ReplicatedSummingMergeTree(n) ORDER BY id;",
    );
    yield* save(
      "to_totals",
      "CREATE MATERIALIZED VIEW to_totals TO totals AS SELECT id, sum(n) AS n FROM events GROUP BY id;",
    );
    const { sql } = yield* run("migrate generate initial");
    expect(sql[0]).toContain("ENGINE = ReplicatedMergeTree ORDER BY id");
    expect(sql[1]).toContain("ENGINE = ReplicatedSummingMergeTree(n) ORDER");
    expect((yield* run("migrate check")).adaptations).toHaveLength(2);

    // The same plan as for a plain table.
    yield* edit("events", "n UInt32", "n UInt32, note String");
    expect((yield* run("migrate generate note --preview")).sql).toEqual([
      "ALTER TABLE events ADD COLUMN note String;",
    ]);

    // Parentheses around one name mean the same, also for a plain engine.
    yield* save("events", events("ReplicatedMergeTree"));
    for (const [from, to] of [
      ["(n)", "((n))"],
      ["((n))", "(n)"],
    ] as const) {
      yield* edit("totals", `MergeTree${from}`, `MergeTree${to}`);
      expect((yield* run("migrate generate none --preview")).sql).toEqual([]);
    }

    // What Clickbox will not do for them, with the reason.
    const table = events("ReplicatedMergeTree");
    for (const [sql, reason] of [
      [
        table.replace("BY id", "BY (id, n)"),
        /rebuild_required.*Create a replacement/,
      ],
      [table.replace("UInt32", "UInt64"), /pass --allow-rewrite/],
      [events("MergeTree"), /engine ReplicatedMergeTree to MergeTree/],
      [events("ReplicatedMergeTree('/t', 'r')"), /own path or replica name/],
    ] as const) {
      yield* save("events", sql);
      expect((yield* run("migrate generate next", 1)).error).toMatch(reason);
    }
    yield* save("events", table.replace("BY id", "BY (id, n)"));
    expect((yield* run("rebuild create events", 1)).error).toMatch(
      /uses ReplicatedMergeTree\. Create a second table/,
    );
    // A view can read a table of somebody else, but not one with its own path.
    yield* save("events", table);
    const theirs = (engine: string) =>
      save("../external/theirs", events(engine).replace("events", "theirs"));
    yield* save(
      "from_theirs",
      "CREATE MATERIALIZED VIEW from_theirs TO totals AS SELECT id, sum(n) AS n FROM theirs GROUP BY id;",
    );
    yield* theirs("ReplicatedMergeTree('/t', 'r')");
    expect((yield* run("migrate generate next --preview", 1)).error).toMatch(
      /an external table with its own path or replica name in Keeper, as theirs has/,
    );
    yield* theirs("ReplicatedMergeTree");
    expect((yield* run("migrate generate next")).sql).toEqual([
      expect.stringContaining("FROM theirs"),
    ]);
    yield* run("migrate check");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("generates a wider type for a replicated table", () =>
  Effect.gen(function* () {
    const { run, save, edit } = yield* project;
    yield* save("events", events("ReplicatedMergeTree"));
    yield* run("migrate generate initial");
    yield* edit("events", "UInt32", "UInt64");
    expect((yield* run("migrate generate wider --allow-rewrite")).sql).toEqual([
      "ALTER TABLE events MODIFY COLUMN n UInt64;",
    ]);
    yield* run("migrate check");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("rebuilds no other table of such a project, also offline", () =>
  Effect.gen(function* () {
    const { run, save, edit } = yield* project;
    yield* save("events", events("ReplicatedMergeTree"));
    yield* save(
      "plain",
      "CREATE TABLE plain (id UInt64, n UInt64) ENGINE = MergeTree ORDER BY id;",
    );
    yield* run("migrate generate initial");
    yield* edit("plain", "BY id", "BY (id, n)");
    expect((yield* run("rebuild create plain", 1)).error).toMatch(
      /does not support replicated tables yet/,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
