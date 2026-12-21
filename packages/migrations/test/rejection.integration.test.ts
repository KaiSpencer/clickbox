import { expect, it } from "@effect/vitest";
import { classifyMigration } from "@clickbox/core/lexer";
import { Effect } from "effect";
import type { MigrationSteps } from "../src/source.ts";
import { validateDeployment, validateReplay } from "../src/validate.ts";

const table = (columns: string, tail = "ENGINE=MergeTree ORDER BY id") =>
  `CREATE TABLE t (id UInt32${columns}) ${tail}`;
const view = (query: string) => "CREATE MATERIALIZED VIEW v TO t AS " + query;

const steps = (statements: readonly string[]) =>
  Effect.forEach(statements, (sql, i) =>
    Effect.map(classifyMigration(sql), (step) => ({
      ...step,
      sql,
      path: String(i),
      digest: "test",
    })),
  );

it.effect.each<readonly [string, string]>([
  // A supported literal default is not blamed for another clause.
  [
    table(
      ", n UInt8 DEFAULT 1, d DateTime CODEC(Delta, ZSTD)",
      "ENGINE=MergeTree ORDER BY id TTL d + INTERVAL 1 DAY",
    ),
    "Not supported: CODEC (d), table TTL.",
  ],
  [
    table(", d DateTime DEFAULT now()"),
    "Not supported: non-literal DEFAULT (d).",
  ],
  [
    table(", a UInt8 MATERIALIZED id, b UInt8 ALIAS id, c UInt8 EPHEMERAL"),
    "Not supported: MATERIALIZED (a), ALIAS (b), EPHEMERAL (c).",
  ],
  [
    table(
      ", a String CODEC(LZ4), b String CODEC(LZ4), c String CODEC(LZ4), d String CODEC(LZ4), e String CODEC(LZ4)",
    ),
    "Not supported: CODEC (a, b, c and 2 more).",
  ],
  [
    table(", d DateTime, x String TTL d + INTERVAL 1 DAY"),
    "Not supported: column TTL (x).",
  ],
  [
    table(", e Enum8('a'=1), l Array(Enum16('b'=2)), n Nested(k String)"),
    "Not supported: type Enum8 (e), type Enum16 (l), type Nested (n).",
  ],
  [table(", s String STATISTICS(tdigest)"), "Not supported: STATISTICS (s)."],
  [
    table(
      ", INDEX i id TYPE minmax, CONSTRAINT c CHECK id > 0, PROJECTION p (SELECT id ORDER BY id)",
    ),
    "Not supported: INDEX (i), CONSTRAINT (c), PROJECTION (p).",
  ],
  [
    table("", "ENGINE=SummingMergeTree ORDER BY id"),
    "Not supported: ENGINE SummingMergeTree.",
  ],
  // Engine arguments can hold credentials. Name the engine only.
  [
    table("", "ENGINE=URL('https://user:secret@example.invalid', CSV)"),
    "Not supported: ENGINE URL.",
  ],
  [
    table(", v UInt8, d UInt8", "ENGINE=ReplacingMergeTree(v, d) ORDER BY id"),
    "Not supported: ENGINE arguments (ReplacingMergeTree).",
  ],
  [
    table(
      ", d Date",
      "ENGINE=MergeTree PARTITION BY toMonday(d) PRIMARY KEY abs(id) ORDER BY abs(id) SAMPLE BY id",
    ),
    "Not supported: ORDER BY expression, PRIMARY KEY expression, PARTITION BY expression, SAMPLE BY.",
  ],
  ["CREATE TABLE t (id UInt32)", "Not supported: table without an ENGINE."],
  [
    "CREATE TABLE t ENGINE=Memory AS SELECT 1 AS id",
    "Not supported: AS SELECT.",
  ],
  ["CREATE TABLE t AS file('x')", "Not supported: AS table function (file)."],
  ["CREATE TABLE t AS u", "Not supported: AS table (u)."],
  [
    "CREATE TABLE db.t (id UInt32) ENGINE=Memory",
    "Not supported: database qualifier (db).",
  ],
  [
    "CREATE TABLE t (j JSON(max_dynamic_paths=8)) ENGINE=Memory",
    "JSON type parameters, such as max_dynamic_paths, are not supported.",
  ],
  [
    table(", n UInt64 DEFAULT " + Array(40).fill("id").join("+")),
    "The SQL parser ran out of stack. Shorten long operator chains or reduce nested subqueries.",
  ],
  [table(", default String"), "Quote names spelled DEFAULT with backticks."],
  [
    table(", n UInt8 DEFAULT 256"),
    "DEFAULT for n must be a quoted String or an in-range integer literal on a matching type.",
  ],
  [
    "ALTER TABLE t ADD COLUMN x String, DROP COLUMN y",
    "Not supported: several ALTER actions in one statement.",
  ],
  ["ALTER TABLE t ADD COLUMN x String CODEC(LZ4)", "Not supported: CODEC (x)."],
  [
    "INSERT INTO t SELECT 1",
    "INSERT needs an unqualified table and literal VALUES rows.",
  ],
  [
    view("SELECT upper(x) AS x FROM s WHERE n > 0"),
    "Not supported: function (upper), operator >.",
  ],
  [
    view("WITH a AS (SELECT x FROM r) SELECT x FROM s JOIN a ON s.x = a.x"),
    "Not supported: JOIN, WITH (a), operator =.",
  ],
  [
    view("SELECT x FROM (SELECT x FROM s) UNION ALL SELECT x FROM db.r"),
    "Not supported: UNION, subquery, database qualifier (db).",
  ],
  // Function arguments can hold credentials too.
  [
    view("SELECT x FROM url('https://user:secret@example.invalid', CSV)"),
    "Not supported: table function (url).",
  ],
  [
    "CREATE MATERIALIZED VIEW v TO t DEFINER='u@h' SQL SECURITY DEFINER AS SELECT x FROM s",
    "Not supported: quoted DEFINER or DEFINER with a host.",
  ],
  [view("SELECT 1 AS x"), "Not supported: SELECT without a source table."],
  [
    "CREATE MATERIALIZED VIEW v TO db.t AS SELECT x FROM s",
    "Not supported: database qualifier (db).",
  ],
])("names what validation refuses in %s", ([sql, reason]) =>
  Effect.gen(function* () {
    const input = yield* steps([sql]);
    expect((yield* Effect.flip(validateReplay(input))).message).toBe(
      "0: Unsupported embedded replay. " + reason,
    );
    expect((yield* Effect.flip(validateDeployment(input))).message).toBe(
      "0: Unsupported deployment SQL. " + reason,
    );
  }),
);

const events =
  "CREATE TABLE t (id UInt32, n UInt16 DEFAULT 1, s String, d Date) ENGINE=MergeTree ORDER BY id";
it.effect.each<readonly [string, string]>([
  [events, "Table t already exists at this point."],
  [
    "ALTER TABLE t ADD COLUMN n UInt8",
    "Column t.n already exists at this point.",
  ],
  ["DROP TABLE missing", "No table missing exists at this point."],
  [
    "ALTER TABLE t DROP COLUMN id",
    "Column t.id is used by the table's engine, sorting key or partition key.",
  ],
  [
    "ALTER TABLE t MODIFY COLUMN missing UInt8",
    "No column t.missing exists at this point.",
  ],
  [
    "ALTER TABLE t MODIFY COLUMN d String",
    "MODIFY COLUMN supports String and integer columns. t.d is Date.",
  ],
  [
    "ALTER TABLE t MODIFY COLUMN n UInt8",
    "Cannot change t.n from UInt16 to UInt8. Only integers of the same signedness can be widened.",
  ],
  [
    "ALTER TABLE t MODIFY COLUMN n UInt32 DEFAULT 2",
    "Change the type and the DEFAULT in separate statements.",
  ],
])("explains why history refuses %s", ([sql, reason]) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      validateReplay(yield* steps([events, sql])),
    );
    expect(error.message).toBe("1: Unsupported embedded replay. " + reason);
  }),
);

const expected =
  "Expected CREATE TABLE, ALTER TABLE ADD COLUMN, CREATE MATERIALIZED VIEW ... TO or literal INSERT";
it.effect.each<readonly [string, string]>([
  [
    table(
      "",
      "ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1024, disk=disk(type=local, path='/x'), min_age=-1",
    ),
    "Not supported in SETTINGS: disk, min_age. Only index_granularity is accepted",
  ],
  [
    table(
      "",
      "ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=8192 COMMENT 'x'",
    ),
    "A table COMMENT after SETTINGS is not supported",
  ],
  [
    table(", s String SETTINGS (min_compress_block_size=1)"),
    "Column SETTINGS are not supported",
  ],
  // A column can share its name with a clause.
  [table(", settings String"), "Quote names spelled SETTINGS with backticks"],
  [table(", async UInt8"), "Quote it with backticks if it is a name"],
  [
    "CREATE TABLE t ON CLUSTER c (id UInt32) ENGINE=Memory",
    "ON CLUSTER is not supported. Migrations run against one server",
  ],
  [
    "ALTER TABLE t ADD INDEX i id TYPE minmax",
    "ALTER TABLE ADD INDEX is not supported. " + expected,
  ],
  [
    "ALTER TABLE t MODIFY TTL d + INTERVAL 1 DAY",
    "ALTER TABLE MODIFY TTL is not supported. " + expected,
  ],
  [
    "ALTER TABLE t DELETE WHERE id = 1",
    "ALTER TABLE DELETE is not supported. " + expected,
  ],
  [
    "ALTER TABLE t MODIFY COLUMN s LowCardinality(String)",
    "MODIFY COLUMN supports one plain type with an optional literal DEFAULT",
  ],
  [
    "ALTER TABLE t DROP COLUMN IF EXISTS s",
    "DROP COLUMN supports one unquoted column without options",
  ],
  [
    "DROP TABLE t SYNC",
    "DROP TABLE supports one unqualified table without options",
  ],
  [
    "CREATE OR REPLACE TABLE t (id UInt32) ENGINE=Memory",
    "CREATE OR REPLACE TABLE is not supported. " + expected,
  ],
  ["CREATE VIEW v AS SELECT 1", "CREATE VIEW is not supported. " + expected],
  [
    "CREATE MATERIALIZED VIEW IF NOT EXISTS v TO t AS SELECT x FROM s",
    "CREATE MATERIALIZED VIEW IF NOT EXISTS is not supported",
  ],
  [
    "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 HOUR TO t AS SELECT x FROM s",
    "REFRESH is not supported on a view",
  ],
  [
    "CREATE MATERIALIZED VIEW v ENGINE=Memory AS SELECT x FROM s",
    "CREATE MATERIALIZED VIEW needs an explicit TO table straight after its name",
  ],
])("names the statement the lexer refuses in %s", ([sql, reason]) =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(classifyMigration(sql))).toContain(reason);
  }),
);

it.live.each([
  [
    "CREATE TABLE t (id UInt8)\nENGINE = MySQL('h', 'd', 't', 'u' 'sentinel')",
    "Syntax error at line 2, column 35. Expected one of: ",
  ],
  [
    "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM remote('h', d, t, 'u' 'sentinel')",
    "Syntax error at line 1, column 73. Expected one of: ",
  ],
  [
    "CREATE TABLE t (id UInt8) ENGINE = MergeTree ORDER BY id COMMENT 'é' 'sentinel. Expected one of: sentinel'",
    "Syntax error at line 1, column 70.",
  ],
  [
    "CREATE TABLE t (id UInt8 ENGINE = URL('http://u:sentinel@h/')",
    "Syntax error at line 1, column 16. Unmatched parentheses.",
  ],
] as const)(
  "reports a syntax error in %s without quoting it",
  ([sql, reason]) =>
    Effect.gen(function* () {
      const step = { path: "a.sql", digest: "", sql };
      const steps = [
        sql.startsWith("CREATE TABLE")
          ? { ...step, kind: "create", target: "t" }
          : { ...step, kind: "view", target: "v", destination: "d" },
      ] as unknown as MigrationSteps;
      for (const validate of [validateReplay, validateDeployment]) {
        const error = yield* Effect.flip(validate(steps));
        expect(error.message).toContain(reason);
        expect(error.message).not.toContain("sentinel");
      }
    }),
);
