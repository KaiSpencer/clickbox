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
// SOURCES.md says where each fixture comes from.
type Row = {
  database: string;
  uuid: string;
  name: string;
  engine: string;
  sql: string;
  columns: readonly (readonly [string, string])[];
};
const cloud = (
  engine: string,
  args: string,
  columns: readonly (readonly [string, string])[] = [
    ["id", "UInt32"],
    ["ver", "UInt64"],
  ],
): Row => ({
  database: "default",
  uuid: crypto.randomUUID(),
  name: "events",
  engine,
  sql:
    "CREATE TABLE default.events (" +
    columns.map(([name, type]) => "`" + name + "` " + type).join(", ") +
    ") ENGINE = " +
    engine +
    "('/clickhouse/tables/{uuid}/{shard}', '{replica}'" +
    args +
    ") ORDER BY id SETTINGS index_granularity = 8192",
  columns,
});
const metadata = (...rows: Row[]) =>
  Layer.succeed(Database)({
    rows: (sql) => {
      if (sql === "CHECK GRANT SHOW TABLES ON *")
        return Effect.succeed([{ result: 1 }]);
      // The views on the server that may write to an adopted table.
      if (sql.includes("WHERE engine='MaterializedView'"))
        return Effect.succeed(
          rows
            .filter((row) => row.engine === "MaterializedView")
            .map((row) => ({ ...row, db: row.database, local: "default" })),
        );
      return Effect.succeed(
        sql.includes("create_table_query AS sql")
          ? rows
          : rows.map((row) => ({ ...row, create_table_query: row.sql })),
      );
    },
    command: () => Effect.die("unexpected write"),
    append: () => Effect.die("unexpected write"),
  });

it.live.each([
  ["SharedMergeTree", "", "MergeTree"],
  ["SharedReplacingMergeTree", ", ver", "ReplacingMergeTree(ver)"],
  ["SharedReplacingMergeTree", "", "ReplacingMergeTree"],
  ["SharedSummingMergeTree", ", ver", "SummingMergeTree(ver)"],
] as const)(
  "%s%s on Cloud matches replayed %s history",
  ([engine, args, local]) =>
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

it.live.each([
  ["SharedMergeTree", "", "MergeTree"],
  ["SharedReplacingMergeTree", ", ver", "ReplacingMergeTree(ver)"],
] as const)(
  "adoption exports a portable baseline from Cloud's %s%s",
  ([engine, args, local]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const root = join(dir, "migrations");
      const { baseline } = yield* adopt(root, false, []).pipe(
        Effect.provide(metadata(cloud(engine, args))),
      );
      const sql =
        "CREATE TABLE events (`id` UInt32, `ver` UInt64) ENGINE = " +
        local +
        " ORDER BY id SETTINGS index_granularity = 8192;\n";
      expect(yield* fs.readFileString(join(dir, "schema", "events.sql"))).toBe(
        sql,
      );
      expect(yield* fs.readFileString(join(root, baseline))).toBe(sql);
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

const totals: Row = {
  database: "default",
  uuid: crypto.randomUUID(),
  name: "totals",
  engine: "SharedMergeTree",
  sql: "CREATE TABLE default.totals (`id` UInt32, `n` UInt64) ENGINE = SharedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}') ORDER BY id SETTINGS index_granularity = 8192",
  columns: [
    ["id", "UInt32"],
    ["n", "UInt64"],
  ],
};

it.live.each([
  [
    "a Shared engine Clickbox does not manage",
    [cloud("SharedCoalescingMergeTree", "")],
    /events \(SharedCoalescingMergeTree\): Unsupported or incomplete definitions/,
  ],
  [
    "a storage policy and names the table",
    [
      cloud("SharedMergeTree", ""),
      {
        ...totals,
        sql: totals.sql.replace("8192", "1024, storage_policy = 's3'"),
      },
    ],
    /^InvalidMigration: totals: Unsupported deployment SQL\. Not supported: SETTINGS \(storage_policy\)\. Select only supported objects/,
  ],
] as const)("adoption refuses %s from Cloud", ([, rows, reason]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const error = yield* Effect.flip(
      adopt(join(dir, "migrations"), false, []).pipe(
        Effect.provide(metadata(...rows)),
      ),
    );
    expect(String(error)).toMatch(reason);
    expect(yield* fs.readDirectory(dir)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("adoption preserves Cloud view security in the portable baseline", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const root = join(dir, "migrations");
    const fixture = [
      cloud("SharedMergeTree", ""),
      totals,
      {
        database: "default",
        uuid: crypto.randomUUID(),
        name: "counts",
        engine: "MaterializedView",
        sql: "CREATE MATERIALIZED VIEW default.counts TO default.totals (`id` UInt32, `n` UInt64) DEFINER = default SQL SECURITY DEFINER AS SELECT id, count() AS n FROM default.events GROUP BY id",
        columns: [
          ["id", "UInt32"],
          ["n", "UInt64"],
        ],
      },
    ] as const;
    const { baseline } = yield* adopt(root, false, []).pipe(
      Effect.provide(metadata(...fixture)),
    );
    const sql = yield* fs.readFileString(join(root, baseline));
    expect(sql).toContain("DEFINER = default SQL SECURITY DEFINER AS SELECT");
    expect(sql).not.toContain("default.counts");
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
