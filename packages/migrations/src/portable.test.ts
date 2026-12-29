import { Effect } from "effect";
import { expect, it } from "@effect/vitest";
import { portable } from "./portable.ts";

// Renderings in the form ClickHouse Cloud documents for MergeTree-family
// tables. packages/migrations/test/SOURCES.md says where each row comes from.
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
    "replacing with version and is_deleted columns",
    `CREATE TABLE default.events (\`id\` UInt32, \`ver\` UInt64, \`deleted\` UInt8) ENGINE = SharedReplacingMergeTree(${keeper}, ver, deleted)${tail}`,
    "SharedReplacingMergeTree",
    `CREATE TABLE events (\`id\` UInt32, \`ver\` UInt64, \`deleted\` UInt8) ENGINE = ReplacingMergeTree(ver, deleted)${tail};`,
    "ReplacingMergeTree",
  ],
  [
    "documented SHOW CREATE TABLE example",
    `CREATE TABLE default.myFirstReplacingMT (\`key\` Int64, \`someCol\` String, \`eventTime\` DateTime) ENGINE = SharedReplacingMergeTree(${keeper}) ORDER BY key`,
    "SharedReplacingMergeTree",
    "CREATE TABLE myFirstReplacingMT (`key` Int64, `someCol` String, `eventTime` DateTime) ENGINE = ReplacingMergeTree ORDER BY key;",
    "ReplacingMergeTree",
  ],
  [
    "summing",
    `CREATE TABLE default.events (\`id\` UInt32, \`n\` UInt64) ENGINE = SharedSummingMergeTree(${keeper})${tail}`,
    "SharedSummingMergeTree",
    `CREATE TABLE events (\`id\` UInt32, \`n\` UInt64) ENGINE = SummingMergeTree${tail};`,
    "SummingMergeTree",
  ],
  ...["settings", "append", "to"].map(
    (name) =>
      [
        "scheduled view after one called " + name + " and no",
        `CREATE MATERIALIZED VIEW default.v REFRESH EVERY 1 DAY DEPENDS ON default.${name}, ${name}.b, default.c APPEND TO default.t (\`id\` UInt32) AS SELECT id FROM default.s`,
        "MaterializedView",
        `CREATE MATERIALIZED VIEW v REFRESH EVERY 1 DAY DEPENDS ON ${name}, ${name}.b, c APPEND TO t (\`id\` UInt32) AS SELECT id FROM s;`,
        "MaterializedView",
      ] as const,
  ),
  [
    "scheduled view and no",
    "CREATE MATERIALIZED VIEW default.v REFRESH EVERY 1 DAY DEPENDS ON default.a, other.b, default.c SETTINGS refresh_retries = 3 APPEND TO default.t (`id` UInt32) AS SELECT s.id FROM default.s INNER JOIN default.r AS depends ON default.id = s.id",
    "MaterializedView",
    "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 DAY DEPENDS ON a, other.b, c SETTINGS refresh_retries = 3 APPEND TO t (`id` UInt32) AS SELECT s.id FROM s INNER JOIN r AS depends ON default.id = s.id;",
    "MaterializedView",
  ],
  [
    "view named to and no",
    "CREATE MATERIALIZED VIEW default.to REFRESH EVERY 1 DAY DEPENDS ON default.as APPEND TO default.t (`id` UInt32) AS SELECT id FROM default.s",
    "MaterializedView",
    "CREATE MATERIALIZED VIEW to REFRESH EVERY 1 DAY DEPENDS ON as APPEND TO t (`id` UInt32) AS SELECT id FROM s;",
    "MaterializedView",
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
    "a materialized view with a definer",
    "CREATE MATERIALIZED VIEW default.mv TO default.totals (`id` UInt32) DEFINER = default SQL SECURITY DEFINER AS SELECT id FROM default.events",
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
    "a Replicated engine with its own Keeper path",
    `CREATE TABLE default.events (\`id\` UInt32) ENGINE = ReplicatedMergeTree('/clickhouse/tables/custom/{shard}', '{replica}')${tail}`,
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

it.effect.each([
  ["JOIN d.b ON 1", "JOIN b ON 1"],
  ["AS a, d.b AS b, (SELECT 1 FROM d.c, d.e) AS f, d.g", undefined],
  ["ARRAY JOIN d.b", "ARRAY JOIN d.b"],
  ["LEFT ARRAY JOIN d.b", "LEFT ARRAY JOIN d.b"],
  ["ARRAY JOIN d.b, d.c", "ARRAY JOIN d.b, d.c"],
  ["WHERE id IN (d.b)", "WHERE id IN (b)"],
  ["WHERE id IN d.b", "WHERE id IN b"],
  ["WHERE id IN (d.b, d.c)", "WHERE id IN (d.b, d.c)"],
  ["GROUP BY d.b, d.c", "GROUP BY d.b, d.c"],
  ["WHERE x = 'JOIN d.b'", "WHERE x = 'JOIN d.b'"],
  ["WHERE d.b.id = 1", "WHERE d.b.id = 1"],
  ["JOIN other.b ON 1", "JOIN other.b ON 1"],
  // The database name doubles as an alias here, so d.b is a column.
  ["AS d WHERE id IN (d.b)", "AS d WHERE id IN (d.b)"],
] as const)("unqualifies local tables only in FROM d.t %s", ([from, to]) =>
  Effect.gen(function* () {
    const expected = to ?? "AS a, b AS b, (SELECT 1 FROM c, e) AS f, g";
    const { sql } = yield* portable(
      "CREATE MATERIALIZED VIEW d.v TO d.o AS SELECT id FROM d.t " + from,
      "d",
    );
    expect(sql).toBe(
      `CREATE MATERIALIZED VIEW v TO o AS SELECT id FROM t ${expected};`,
    );
  }),
);

it.effect.each([
  ["app", "dictGet('app.d', 'name', id)", "dictGet('d', 'name', id)"],
  ["my-db", "dictHas('my-db.d', id)", "dictHas('d', id)"],
  ["it's", "dictGetString('it\\'s.d', 'n', id)", "dictGetString('d', 'n', id)"],
  ["é", "dictGet('é.d', 'ü', id)", "dictGet('d', 'ü', id)"],
  // Another database, and text that only looks like a name.
  ["app", "dictGet('other.d', 'name', id)", undefined],
  ["app", "dictGet('d', 'app.d', id)", undefined],
  ["app", "concat('app.d', name)", undefined],
] as const)("in %s, makes %s portable", ([database, written, expected]) =>
  Effect.gen(function* () {
    const stored = (value: string) =>
      `(\`id\` UInt64, \`x\` String DEFAULT ${value}) ENGINE = MergeTree ORDER BY id`;
    expect(
      (yield* portable(
        `CREATE TABLE \`${database.replace("'", "\\'")}\`.t ` + stored(written),
        database,
      )).sql,
    ).toContain(stored(expected ?? written));
  }),
);

// Servers before 26.8 leave the parentheses around one name out.
it.effect.each([
  ["SummingMergeTree((n))", "SummingMergeTree(n)"],
  ["SummingMergeTree((`a b`))", "SummingMergeTree(`a b`)"],
  ["ReplacingMergeTree((ver), (gone))", "ReplacingMergeTree(ver, gone)"],
  [`SharedSummingMergeTree(${keeper}, (n))`, "SummingMergeTree(n)"],
  [
    `ReplicatedSummingMergeTree(${keeper}, (n))`,
    "ReplicatedSummingMergeTree(n)",
  ],
  [
    "ReplicatedSummingMergeTree('/t', 'r', (n))",
    "ReplicatedSummingMergeTree('/t', 'r', n)",
  ],
  // These say something else, or are no engine of Clickbox.
  ["SummingMergeTree((n, m))"],
  ["SummingMergeTree(tuple(n))"],
  ["SummingMergeTree(f(n))"],
  ["Buffer((n))"],
  ["SummingMergeTree"],
] as const)("reads one name in parentheses in %s", ([engine, expected]) =>
  Effect.gen(function* () {
    const rest = " PARTITION BY (id) ORDER BY (id)";
    const { sql } = yield* portable(
      "CREATE TABLE d.t (`n` UInt64 DEFAULT (1)) ENGINE = " + engine + rest,
      "d",
    );
    expect(sql).toBe(
      `CREATE TABLE t (\`n\` UInt64 DEFAULT (1)) ENGINE = ${expected ?? engine}${rest};`,
    );
  }),
);
