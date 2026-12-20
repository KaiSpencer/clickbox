import { Effect } from "effect";
import { expect, it } from "@effect/vitest";
import { portable } from "./portable.ts";

// Renderings reported by ClickHouse Cloud for ENGINE = MergeTree tables.
const keeper = "'/clickhouse/tables/{uuid}/{shard}', '{replica}'";
const tail = " ORDER BY id SETTINGS index_granularity = 8192";

it.effect.each([
  [
    "plain",
    `CREATE TABLE default.events (\`id\` UInt32, \`note\` String COMMENT 'é ✓') ENGINE = SharedMergeTree(${keeper})${tail}`,
    "SharedMergeTree",
    `CREATE TABLE events (\`id\` UInt32, \`note\` String COMMENT 'é ✓') ENGINE = MergeTree${tail};`,
    "MergeTree",
  ],
  [
    "replacing with a version column",
    `CREATE TABLE default.events (\`id\` UInt32, \`ver\` UInt64) ENGINE = SharedReplacingMergeTree(${keeper}, ver)${tail}`,
    "SharedReplacingMergeTree",
    `CREATE TABLE events (\`id\` UInt32, \`ver\` UInt64) ENGINE = ReplacingMergeTree(ver)${tail};`,
    "ReplacingMergeTree",
  ],
  [
    "replacing without arguments",
    `CREATE TABLE default.events (\`id\` UInt32) ENGINE = SharedReplacingMergeTree(${keeper})${tail}`,
    "SharedReplacingMergeTree",
    `CREATE TABLE events (\`id\` UInt32) ENGINE = ReplacingMergeTree${tail};`,
    "ReplacingMergeTree",
  ],
  [
    "a backtick-quoted database",
    `CREATE TABLE \`my-db\`.events (\`id\` UInt32) ENGINE = SharedMergeTree(${keeper})${tail}`,
    "SharedMergeTree",
    `CREATE TABLE events (\`id\` UInt32) ENGINE = MergeTree${tail};`,
    "MergeTree",
  ],
] as const)("normalises Cloud's %s table", ([, sql, engine, expected, local]) =>
  Effect.gen(function* () {
    const database = sql.includes("my-db") ? "my-db" : "default";
    expect(yield* portable(sql, database, engine)).toEqual({
      sql: expected,
      engine: local,
    });
  }),
);

it.effect.each([
  ["default", "engine"],
  ["engine", "events"],
  ["engine", "engine"],
] as const)(
  "normalises a table whose qualified name %s.%s contains the word engine",
  ([database, table]) =>
    Effect.gen(function* () {
      const sql = `CREATE TABLE ${database}.${table} (\`id\` UInt32) ENGINE = SharedMergeTree(${keeper})${tail}`;
      expect(yield* portable(sql, database, "SharedMergeTree")).toEqual({
        sql: `CREATE TABLE ${table} (\`id\` UInt32) ENGINE = MergeTree${tail};`,
        engine: "MergeTree",
      });
    }),
);

it.effect.each([
  [
    "a materialized view",
    `CREATE MATERIALIZED VIEW default.mv TO default.totals (\`id\` UInt32) AS SELECT id FROM default.events WHERE engine = 'SharedMergeTree(${keeper.replaceAll("'", "\\'")})'`,
    "MaterializedView",
  ],
  [
    "a view with an inner Shared engine",
    `CREATE MATERIALIZED VIEW default.mv (\`id\` UInt32) ENGINE = SharedMergeTree(${keeper}) ORDER BY id AS SELECT id FROM default.events`,
    "MaterializedView",
  ],
  [
    "a non-default Keeper path",
    `CREATE TABLE default.events (\`id\` UInt32) ENGINE = SharedMergeTree('/clickhouse/tables/custom/{shard}', '{replica}')${tail}`,
    "SharedMergeTree",
  ],
  [
    "a non-default replica macro",
    `CREATE TABLE default.events (\`id\` UInt32) ENGINE = SharedMergeTree('/clickhouse/tables/{uuid}/{shard}', 'r1')${tail}`,
    "SharedMergeTree",
  ],
  [
    "a user-authored Replicated engine",
    `CREATE TABLE default.events (\`id\` UInt32) ENGINE = ReplicatedMergeTree(${keeper})${tail}`,
    "ReplicatedMergeTree",
  ],
  [
    "literals and comments",
    `CREATE TABLE default.t (\`engine\` String DEFAULT 'ENGINE = SharedMergeTree(${keeper.replaceAll("'", "\\'")})') /* ENGINE = SharedMergeTree(${keeper}) */ ENGINE = Memory COMMENT 'SharedMergeTree('`,
    "Memory",
  ],
] as const)(
  "leaves %s untouched apart from local qualifiers",
  ([, sql, engine]) =>
    Effect.gen(function* () {
      const result = yield* portable(sql, "default", engine);
      expect(result).toEqual({
        sql: sql.replace(/(TABLE|VIEW|TO|FROM) default\./g, "$1 ") + ";",
        engine,
      });
    }),
);
