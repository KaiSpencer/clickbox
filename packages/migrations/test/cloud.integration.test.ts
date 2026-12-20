import { expect, it } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem, Layer } from "effect";
import { join } from "node:path";
import { adopt } from "../src/adopt.ts";
import { parseChanges } from "../src/generate.ts";
import { drift } from "../src/schema.ts";

// ClickHouse Cloud reports ENGINE = MergeTree tables like this. SharedMergeTree
// exists only on Cloud, so fake its metadata and replay the rest in chDB.
const cloud = (engine: string, args: string) => ({
  database: "default",
  name: "events",
  engine,
  sql:
    "CREATE TABLE default.events (`id` UInt32, `ver` UInt64) ENGINE = " +
    engine +
    "('/clickhouse/tables/{uuid}/{shard}', '{replica}'" +
    args +
    ") ORDER BY id SETTINGS index_granularity = 8192",
  columns: [
    ["id", "UInt32"],
    ["ver", "UInt64"],
  ],
});
const metadata = (row: ReturnType<typeof cloud>) =>
  Layer.succeed(Database)({
    rows: (sql) =>
      Effect.succeed(
        sql.includes("create_table_query AS sql")
          ? [row]
          : [{ ...row, create_table_query: row.sql }],
      ),
    command: () => Effect.die("unexpected write"),
    append: () => Effect.die("unexpected write"),
  });

it.live.each([
  ["SharedMergeTree", "", "MergeTree"],
  ["SharedReplacingMergeTree", ", ver", "ReplacingMergeTree(ver)"],
] as const)("%s on Cloud matches replayed history", ([engine, args, local]) =>
  Effect.gen(function* () {
    const applied = yield* Effect.scoped(
      parseChanges([
        "CREATE TABLE events (id UInt32, ver UInt64) ENGINE = " +
          local +
          " ORDER BY id;",
      ]),
    );
    const result = yield* drift(applied).pipe(
      Effect.provide(metadata(cloud(engine, args))),
    );
    expect(result.changes).toEqual([]);
    expect(result.actual).toEqual(result.expected);
  }).pipe(Effect.provide(platform)),
);

it.live("adoption exports a portable MergeTree baseline from Cloud", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const root = join(dir, "migrations");
    const { baseline } = yield* adopt(root, false, []).pipe(
      Effect.provide(metadata(cloud("SharedMergeTree", ""))),
    );
    const sql =
      "CREATE TABLE events (`id` UInt32, `ver` UInt64) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192;\n";
    expect(yield* fs.readFileString(join(dir, "schema", "events.sql"))).toBe(
      sql,
    );
    expect(yield* fs.readFileString(join(root, baseline))).toBe(sql);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
