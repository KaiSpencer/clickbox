import { expect, it } from "@effect/vitest";
import { classifyMigration } from "@clickbox/core/lexer";
import { Effect } from "effect";
import type { MigrationSteps } from "../src/source.ts";
import { classify } from "../src/model.ts";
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
  // Only the clause at fault is named, not the supported ones around it.
  [
    table(
      ", n UInt8 DEFAULT 1, d DateTime CODEC(Delta, ZSTD)",
      "ENGINE=MergeTree ORDER BY id TTL d + INTERVAL 1 DAY TO VOLUME 'cold', d + INTERVAL 2 DAY SETTINGS ttl_only_drop_parts=1, storage_policy='tiered'",
    ),
    "Not supported: TTL TO VOLUME (cold), SETTINGS (storage_policy).",
  ],
  [
    table("", "ENGINE=MergeTree ORDER BY id SETTINGS DISK='s3'"),
    "Not supported: SETTINGS (DISK).",
  ],
  [
    table(
      "",
      "ENGINE=MergeTree ORDER BY id SETTINGS disk=disk(type=s3, secret_access_key='hunter2')",
    ),
    "A setting whose value is a call, such as disk(...), is not supported.",
  ],
  [
    table(
      "",
      "ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1 SETTINGS max_threads=1",
    ),
    "Not supported: second SETTINGS clause.",
  ],
  [
    table(", a UInt8 DEFAULT (SELECT max(id) FROM u)"),
    "Not supported: subquery.",
  ],
  [
    table(", CONSTRAINT c CHECK id IN (SELECT id FROM u)"),
    "Not supported: subquery.",
  ],
  [
    table(", a UInt8 MATERIALIZED id IN allowed"),
    "Not supported: table or column after IN.",
  ],
  [
    table(", a String DEFAULT file('/etc/hosts')"),
    "Migrations cannot reach outside their database: function file.",
  ],
  [
    table(", PROJECTION p (SELECT dictGetString('d', 'a', id) ORDER BY id)"),
    "Migrations cannot reach outside their database: function dictGetString.",
  ],
  [
    table(", INDEX i dictGetUInt8('d', 'a', id) TYPE minmax"),
    "Migrations cannot reach outside their database: function dictGetUInt8.",
  ],
  [
    "CREATE TABLE t UUID '11111111-1111-1111-1111-111111111111' (id UInt32) ENGINE=Memory",
    "Not supported: UUID.",
  ],
  [
    table("", "ENGINE=MergeTree ORDER BY id UNIQUE KEY id"),
    "Not supported: UNIQUE KEY.",
  ],
  [
    table("", "ENGINE=ReplicatedSummingMergeTree('/a', 'r') ORDER BY id"),
    "Not supported: ENGINE ReplicatedSummingMergeTree.",
  ],
  // Engine arguments can hold credentials. Name the engine only.
  [
    table("", "ENGINE=URL('https://user:secret@example.invalid', CSV)"),
    "Not supported: ENGINE URL.",
  ],
  [
    table(", d Date", "ENGINE=MergeTree(d, id, 8192)"),
    "Not supported: ENGINE arguments (MergeTree).",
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
  // Types in a JSON column are part of the definition, so the rules apply to
  // everything around them.
  [
    table(
      ", j JSON(max_dynamic_paths=8, a UInt8, SKIP b), a UInt8 DEFAULT dictIsIn('d', id, 1)",
    ),
    "Migrations cannot reach outside their database: function dictIsIn.",
  ],
  [
    table(", j JSON(a UInt8), n UInt8 DEFAULT 256"),
    "DEFAULT for n is out of range for UInt8.",
  ],
  [
    table(", n UInt64 DEFAULT " + Array(40).fill("id").join("+")),
    "The SQL parser ran out of stack. Shorten long operator chains or reduce nested subqueries.",
  ],
  [
    "ALTER TABLE t ADD COLUMN n UInt8 DEFAULT 256",
    "DEFAULT for n is out of range for UInt8.",
  ],
  [
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS n Int8 DEFAULT -129 AFTER id",
    "DEFAULT for n is out of range for Int8.",
  ],
  [
    "ALTER TABLE t ADD COLUMN n UInt8 MATERIALIZED 256 FIRST",
    "MATERIALIZED for n is out of range for UInt8.",
  ],
  [table(", n UInt8 DEFAULT 256"), "DEFAULT for n is out of range for UInt8."],
  [table(", n Int8 DEFAULT -129"), "DEFAULT for n is out of range for Int8."],
  ...(
    [
      ['"n" UInt8 DEFAULT 256', "UInt8"],
      ['"\\x6e" UInt8 DEFAULT 256', "UInt8"],
      ["n UInt8 DEFAULT (256)", "UInt8"],
      ["n UInt8 DEFAULT ((256))", "UInt8"],
      ["n UInt8 DEFAULT 0x100", "UInt8"],
      ["n UInt8 DEFAULT 1.5", "UInt8"],
      ["n UInt8 DEFAULT '300'", "UInt8"],
      ["n Nullable(UInt8) DEFAULT 256", "UInt8"],
      ["n UInt8 NULL DEFAULT 256", "UInt8"],
      ["n Array(Nullable(UInt8)) DEFAULT [1, 256]", "UInt8"],
      ["n TINYINT DEFAULT 200", "Int8"],
      ["n INT UNSIGNED DEFAULT -1", "UInt32"],
      ["n UInt128 DEFAULT -1", "UInt128"],
      ["n Int64 DEFAULT 9223372036854775808", "Int64"],
      ["n UInt32 DEFAULT 1e18", "UInt32"],
      ["n UInt64 DEFAULT 1e100", "UInt64"],
      ["n UInt8 DEFAULT 1_000", "UInt8"],
      ["n UInt64 DEFAULT 9007199254740993e0", "UInt64"],
      ["n UInt64 DEFAULT 9007199254740993.0", "UInt64"],
      ["n Map(String, UInt8) DEFAULT [('a', 256)]", "UInt8"],
      ["n UInt8 DEFAULT 0b100000001", "UInt8"],
      ["n UInt8 DEFAULT +300", "UInt8"],
      ["n UInt8 DEFAULT -(1)", "UInt8"],
      ["n UInt8 DEFAULT $$300$$", "UInt8"],
      ["n Nullable(UInt8) DEFAULT '-0'", "UInt8"],
      ["n Tuple(UInt8, UInt8) DEFAULT (1, 256)", "UInt8"],
      ["n Tuple(a String, b UInt8) DEFAULT ('x', 256)", "UInt8"],
      ["n Array(Tuple(UInt16, UInt8)) DEFAULT [(256, 1), (1, 256)]", "UInt8"],
      ["n Array(UInt8) DEFAULT array('256')", "UInt8"],
      ["n Map(String, UInt8) DEFAULT map('a', 256)", "UInt8"],
      ["n SimpleAggregateFunction(sum, UInt64) DEFAULT -1", "UInt64"],
      [
        "k UInt8 ALIAS id COMMENT 'x', n UInt8 DEFAULT 256 COMMENT 'y'",
        "UInt8",
      ],
    ] as const
  ).map(
    ([column, type]) =>
      [
        table(", " + column),
        "DEFAULT for n is out of range for " + type + ".",
      ] as const,
  ),
  [
    table(", n UInt64 DEFAULT 18446744073709551616"),
    "The SQL parser cannot represent whole numbers of 2^64 or more.",
  ],
  ...[
    "Array(UInt8) DEFAULT '[256]'",
    "Array(UInt8) DEFAULT `array`(256)",
    "Array(UInt8) DEFAULT [true, 200]",
    "UInt8 DEFAULT -(-128)",
    "Map(String, UInt8) DEFAULT (['a', 'b'], [256, 2])",
    "Tuple(UInt8, UInt8) DEFAULT `tuple`(256, 1)",
    "UInt8 DEFAULT '\\x3256'",
    "UInt8 DEFAULT -true",
    "Nullable(UInt8) DEFAULT ''",
  ].map(
    (column) =>
      [
        table(", n " + column),
        "Cannot check that the DEFAULT for n fits UInt8. Write it as a plain literal, and quote names spelled like a column clause with backticks.",
      ] as const,
  ),
  ...[
    "Int128 DEFAULT 1e21",
    "Int128 DEFAULT -(9223372036854775809)",
    "Int128 DEFAULT 1000000000000000000000",
    "Int128 MATERIALIZED -1e21",
    "Array(Nullable(Int128)) DEFAULT [1e21]",
  ].map(
    (column) =>
      [
        table(", n " + column),
        "Cannot check that the " +
          (column.includes("MATERIALIZED") ? "MATERIALIZED" : "DEFAULT") +
          " for n fits Int128. Write the number in single quotes.",
      ] as const,
  ),
  // An expression does not hide the numbers beside it.
  ...(
    [
      ["Tuple(UInt8, UInt32) DEFAULT (256, id)", "UInt8"],
      ["Array(UInt8) DEFAULT [id, (256)]", "UInt8"],
      ["Tuple(UInt8, UInt32) DEFAULT `tuple`(256, id)", "UInt8"],
      ["Tuple(UInt8, UInt32) DEFAULT (256 AS a, id)", "UInt8"],
      ["Tuple(Array(UInt8), UInt32) DEFAULT ([1, 256] AS a, id)", "UInt8"],
      ["Array(UInt8) DEFAULT [length('a, b]'), 256]", "UInt8"],
      ["Map(String, UInt8) DEFAULT map('a', 256, 'b', id)", "UInt8"],
      ["Map(String, UInt8) DEFAULT [('a', id), ('b', 256)]", "UInt8"],
      ["Array(Tuple(UInt8, UInt8)) DEFAULT [(id, 1), (id, 256)]", "UInt8"],
    ] as const
  ).map(
    ([column, type]) =>
      [
        table(", n " + column),
        "DEFAULT for n is out of range for " + type + ".",
      ] as const,
  ),
  [
    table(", n Tuple(Int128, UInt32) DEFAULT (1e21, id)"),
    "Cannot check that the DEFAULT for n fits Int128. Write the number in single quotes.",
  ],
  [
    table(", n Array(Tuple(UInt8, Float64)) DEFAULT [(id > 0, 1.5), (7, 2)]"),
    "Cannot check that the DEFAULT for n fits UInt8. Write it as a plain literal, and quote names spelled like a column clause with backticks.",
  ],
  [
    table(", n Tuple(UInt32, UInt8) DEFAULT (256 AS a, a)"),
    "Cannot check that the DEFAULT for n fits UInt8. Write it as a plain literal, and quote names spelled like a column clause with backticks.",
  ],
  [
    table(
      ", p Tuple(Bool, Float64), n Array(Tuple(UInt8, Float64)) DEFAULT [p, (7, 2)]",
    ),
    "Cannot check that the DEFAULT for n fits UInt8. Write it as a plain literal, and quote names spelled like a column clause with backticks.",
  ],
  [
    table(
      ", p Tuple(Bool, Float64), n Map(UInt8, Float64) DEFAULT [p, (7, 2)]",
    ),
    "Cannot check that the DEFAULT for n fits UInt8. Write it as a plain literal, and quote names spelled like a column clause with backticks.",
  ],
  [
    table(", CONSTRAINT c CHECK cityHash64(*) != 0"),
    "Not supported: * in CONSTRAINT c.",
  ],
  [
    table(", CONSTRAINT c CHECK isNotNull(tuple(*))"),
    "Not supported: * in CONSTRAINT c.",
  ],
  [
    table(", n UInt64 DEFAULT row_number() OVER ()"),
    "Not supported: window function in an expression.",
  ],
  [
    table(", CONSTRAINT c CHECK row_number() OVER (ORDER BY id) > 0"),
    "Not supported: window function in CONSTRAINT c.",
  ],
  [
    table(", n Array(Int8) DEFAULT [id, -(-128)]"),
    "Cannot check that the DEFAULT for n fits Int8. Write it as a plain literal, and quote names spelled like a column clause with backticks.",
  ],
  [
    table(", n UInt8 MATERIALIZED 256"),
    "MATERIALIZED for n is out of range for UInt8.",
  ],
  [
    "ALTER TABLE t ADD COLUMN x UInt8 DEFAULT 1 PRIMARY KEY",
    "Not supported: PRIMARY KEY (x).",
  ],
  [
    "ALTER TABLE t ADD COLUMN x DEFAULT 1",
    "Not supported: column without a type (x).",
  ],
  [
    "ALTER TABLE t ADD COLUMN x UInt8 DEFAULT (SELECT 1)",
    "Not supported: subquery.",
  ],
  [
    "ALTER TABLE t ADD COLUMN x UInt8 DEFAULT id IN (u)",
    "Not supported: table or column after IN.",
  ],
  [
    "ALTER TABLE t ADD COLUMN x UInt8 DEFAULT count() OVER ()",
    "Not supported: window function in an expression.",
  ],
  [
    "ALTER TABLE t ADD COLUMN x String COLLATE binary",
    "Not supported: COLLATE (x).",
  ],
  [
    "ALTER TABLE t MODIFY SETTING storage_policy = 'x', DISK = 'y'",
    "Not supported: SETTINGS (storage_policy, DISK).",
  ],
  [
    "ALTER TABLE t RESET SETTING ttl_only_drop_parts, storage_policy",
    "Not supported: SETTINGS (storage_policy).",
  ],
  [
    "ALTER TABLE t MODIFY SETTING index_granularity = 1024",
    "Not supported: SETTINGS that only a new table can have (index_granularity).",
  ],
  [
    "ALTER TABLE t RESET SETTING enable_block_number_column",
    "Not supported: SETTINGS that only a new table can have (enable_block_number_column).",
  ],
  [
    "ALTER TABLE t MODIFY SETTING ttl_only_drop_parts = DEFAULT",
    "Not supported: SETTING = DEFAULT instead of RESET SETTING (ttl_only_drop_parts).",
  ],
  [
    "ALTER TABLE t MODIFY SETTING param_x = 1",
    "Not supported: SETTING param_*.",
  ],
  [
    "ALTER TABLE t MODIFY SETTING disk = disk(type = s3, secret_access_key = 'hunter2')",
    "A setting whose value is a call, such as disk(...), is not supported.",
  ],
  [
    "ALTER TABLE t ADD COLUMN x String SETTINGS (storage_policy = 'x')",
    "Not supported: SETTINGS (storage_policy).",
  ],
  [
    view("SELECT x FROM s SETTINGS max_threads = 1"),
    "Not supported: SETTINGS (max_threads).",
  ],
  [
    "INSERT INTO t SELECT 1",
    "INSERT needs an unqualified table and literal VALUES rows.",
  ],
  [
    view(
      "SELECT x FROM s JOIN (SELECT x, dictGet('d', 'a', x) AS y FROM r) USING x",
    ),
    "No dictionary d exists at this point. Clickbox supports dictGet and dictHas only for a dictionary that an earlier migration creates.",
  ],
  [
    view(
      "WITH (SELECT max(x) FROM url('http://a/')) AS m SELECT x + m AS x FROM s",
    ),
    "Not supported: table function (url).",
  ],
  [
    view("SELECT x FROM s WHERE x IN remote('h', d, t)"),
    "Migrations cannot reach outside their database: function remote after IN.",
  ],
  [
    view("SELECT x FROM s WHERE x IN other.r"),
    "Migrations cannot reach outside their database: qualified name other.r after IN.",
  ],
  [view("SELECT COLUMNS('x') FROM s"), "Not supported: COLUMNS."],
  ...["x IN r", "x NOT IN (r)", "x IN (SELECT y FROM q WHERE y IN r)"].map(
    (condition) =>
      [
        view("SELECT x FROM s WHERE " + condition),
        "Not supported: table, column or alias after IN (r). Use a subquery, such as IN (SELECT id FROM r).",
      ] as const,
  ),
  ...[
    "SELECT db.s.x AS x FROM s",
    "SELECT x FROM s WHERE db.s.x > 0",
    "SELECT db.s.* FROM s",
    "SELECT db.s.x AS x FROM s WHERE x IN (SELECT y AS db FROM r AS db)",
    "SELECT db.s.x AS x FROM s CROSS JOIN (SELECT 1 AS y) AS db",
    "SELECT db.s.x AS x FROM s AS db",
  ].map(
    (query) =>
      [view(query), "Not supported: database qualifier (db)."] as const,
  ),
  [
    view("SELECT x FROM (SELECT 1 AS x)"),
    "A view needs a table as its first source.",
  ],
  [
    view("SELECT x FROM (SELECT x FROM s) UNION ALL SELECT x FROM db.r"),
    "Not supported: UNION, database qualifier (db).",
  ],
  ...(
    [
      ["INTERSECT", "SELECT x FROM s INTERSECT SELECT x FROM s"],
      ["EXCEPT", "SELECT x FROM (SELECT x FROM s EXCEPT SELECT x FROM r)"],
      [
        "INTERSECT",
        "WITH a AS (SELECT x FROM s INTERSECT DISTINCT SELECT x FROM r) SELECT x FROM (SELECT x FROM a)",
      ],
      [
        "EXCEPT",
        "SELECT x FROM (SELECT x FROM s UNION ALL SELECT x FROM (SELECT x FROM s EXCEPT SELECT x FROM r))",
      ],
      [
        "EXCEPT",
        "SELECT x FROM (WITH a AS (SELECT x FROM s EXCEPT SELECT x FROM r) SELECT x FROM s UNION ALL SELECT x FROM a)",
      ],
    ] as const
  ).map(
    ([operation, query]) =>
      [view(query), "Not supported: " + operation + "."] as const,
  ),
  ...(
    [
      ["FINAL", "SELECT x FROM (SELECT x FROM s FINAL)"],
      ["SAMPLE", "SELECT x FROM s SAMPLE 1"],
      [
        "PREWHERE",
        "WITH a AS (SELECT x FROM s PREWHERE x > 0) SELECT x FROM a",
      ],
      [
        "FINAL",
        "SELECT x FROM (SELECT x FROM s UNION ALL SELECT x FROM r FINAL)",
      ],
      ["PREWHERE", "SELECT x FROM s JOIN r USING (x) PREWHERE x > 0"],
    ] as const
  ).map(
    ([clause, query]) =>
      [view(query), "Not supported: " + clause + "."] as const,
  ),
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

it.effect("accepts defaults at the limits of their type", () =>
  Effect.gen(function* () {
    yield* validateReplay(
      yield* steps([
        table(
          ", a UInt8 DEFAULT (255), b Int64 DEFAULT 9223372036854775807, c Int64 DEFAULT (-9223372036854775808), d UInt64 DEFAULT 18446744073709551615, e Nullable(Int8) DEFAULT NULL, f UInt8 DEFAULT true, g UInt8 DEFAULT '5', h Array(UInt8) DEFAULT [], i UInt64 DEFAULT 1e18, j UInt8 DEFAULT 256 - 1, k UInt64 MATERIALIZED 18446744073709551615, l UInt64 DEFAULT ( 18446744073709551615 ), m Array(UInt64) DEFAULT [18446744073709551615], n Tuple(UInt8, Array(Int8)) DEFAULT (255, [-128]), o UInt8 EPHEMERAL, o2 UInt8 EPHEMERAL COMMENT 'x', p Array(UInt8) DEFAULT '[]', q Enum8('a' = 1) DEFAULT 'a', r DateTime DEFAULT '2020-01-01 00:00:00', s UInt8 DEFAULT 010, s2 UInt8 DEFAULT 25e1, s3 Map(String, UInt8) DEFAULT map(), s4 Array(Array(UInt8)) DEFAULT [[], [1]], s5 Nullable(UInt8) DEFAULT 1.0, t UInt128 DEFAULT '340282366920938463463374607431768211455', t2 Int128 DEFAULT '1000000000000000000000', t3 Int128 DEFAULT 1e19, t4 Tuple(UInt8, UInt32) DEFAULT (255, id), t8 Array(Tuple(UInt32, UInt8)) DEFAULT [(id, 5), (id + 1, 6)], t5 Array(UInt8) DEFAULT [id, id - 1, 256 - 1, abs(-300)], t6 Map(String, UInt8) DEFAULT map('a', id, 'b', 2), t7 Array(UInt8) DEFAULT arrayMap(x -> (x, 256).1, [1, id])",
        ),
      ]),
    );
  }),
);

it.effect("leaves an unknown type to ClickHouse", () =>
  Effect.gen(function* () {
    yield* validateReplay(
      yield* steps([table(", n UInt99999999999999999999 DEFAULT 1")]),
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

const used =
  "CREATE TABLE t (id UInt32, d Date, n UInt16 DEFAULT 1, s String, m UInt64 MATERIALIZED n + 1, a String ALIAS upper(s), e UInt8 EPHEMERAL, x UInt8 DEFAULT n, p Tuple(q UInt8), l String TTL d + INTERVAL 1 DAY, INDEX i p.q TYPE minmax, CONSTRAINT c CHECK d > '2020-01-01', PROJECTION j (SELECT s, count() GROUP BY s), g UInt16, f UInt16, CONSTRAINT h CHECK bitNot(g) < 65536, INDEX k (f, id) TYPE minmax, w UInt16, INDEX v hex(w) TYPE minmax) ENGINE=MergeTree ORDER BY id";
it.effect.each<readonly [readonly string[], string]>([
  [
    ["DROP COLUMN n"],
    "Column t.n is used by the MATERIALIZED expression of m.",
  ],
  [
    ["DROP COLUMN m", "DROP COLUMN n"],
    "Column t.n is used by the DEFAULT expression of x.",
  ],
  [["DROP COLUMN d"], "Column t.d is used by the TTL of l."],
  [["DROP COLUMN l", "DROP COLUMN d"], "Column t.d is used by CONSTRAINT c."],
  [["DROP COLUMN p"], "Column t.p is used by INDEX i."],
  [["DROP COLUMN a", "DROP COLUMN s"], "Column t.s is used by PROJECTION j."],
  [["RENAME COLUMN s TO z"], "Column t.s is used by PROJECTION j."],
  // The clause follows a rename, and so does its owner.
  [
    ["RENAME COLUMN n TO k", "RENAME COLUMN m TO w", "DROP COLUMN k"],
    "Column t.k is used by the MATERIALIZED expression of w.",
  ],
  // Widening a column can change the result of an expression that uses it.
  [
    ["MODIFY COLUMN n UInt32"],
    "Column t.n is used by the MATERIALIZED expression of m.",
  ],
  [
    ["DROP COLUMN m", "MODIFY COLUMN n UInt32"],
    "Column t.n is used by the DEFAULT expression of x.",
  ],
  [["MODIFY COLUMN g UInt32"], "Column t.g is used by CONSTRAINT h."],
  [["MODIFY COLUMN w UInt32"], "Column t.w is used by INDEX v."],
  [
    ["MODIFY COLUMN m UInt64 DEFAULT 1"],
    "MODIFY COLUMN does not support MATERIALIZED columns, such as t.m.",
  ],
  [
    ["MODIFY COLUMN a String"],
    "MODIFY COLUMN does not support ALIAS columns, such as t.a.",
  ],
  [
    ["MODIFY COLUMN e REMOVE DEFAULT"],
    "MODIFY COLUMN does not support EPHEMERAL columns, such as t.e.",
  ],
])("names the clause that keeps a column in %j", ([alters, reason]) =>
  Effect.gen(function* () {
    const input = yield* steps([
      used,
      ...alters.map((alter) => "ALTER TABLE t " + alter),
    ]);
    expect((yield* Effect.flip(validateReplay(input))).message).toBe(
      alters.length + ": Unsupported embedded replay. " + reason,
    );
  }),
);
it.effect.each<readonly [readonly string[], string | undefined]>([
  [
    ["ADD COLUMN x UInt32 DEFAULT n", "DROP COLUMN n"],
    "Column u.n is used by the DEFAULT expression of x.",
  ],
  [
    ["ADD COLUMN x String TTL d", "DROP COLUMN d"],
    "Column u.d is used by the TTL of x.",
  ],
  [
    ["ADD COLUMN x UInt32 DEFAULT n", "DROP COLUMN x", "DROP COLUMN n"],
    undefined,
  ],
  // Nothing is added, so nothing uses n.
  [["ADD COLUMN IF NOT EXISTS d Date DEFAULT n", "DROP COLUMN n"], undefined],
])("follows the columns that a new column uses in %j", ([alters, reason]) =>
  Effect.gen(function* () {
    const checked = validateReplay(
      yield* steps([
        "CREATE TABLE u (id UInt32, n UInt32, d Date) ENGINE=MergeTree ORDER BY id",
        ...alters.map((alter) => "ALTER TABLE u " + alter),
      ]),
    );
    if (!reason) return yield* checked;
    expect((yield* Effect.flip(checked)).message).toContain(reason);
  }),
);

it.effect.each<readonly [readonly string[], string | undefined]>([
  [["ADD INDEX i n TYPE minmax", "DROP COLUMN n"], "used by INDEX i."],
  [["ADD INDEX i n TYPE minmax", "DROP INDEX i", "DROP COLUMN n"], undefined],
  [["ADD INDEX i n + 1 TYPE minmax", "MODIFY COLUMN n UInt64"], "INDEX i."],
  [["ADD INDEX i n TYPE minmax", "MODIFY COLUMN n UInt64"], undefined],
  [["ADD INDEX `i j` d TYPE minmax", "DROP INDEX `i j`"], undefined],
  [["ADD INDEX a n TYPE minmax"], "Index u.a already exists at this point."],
  [["ADD INDEX IF NOT EXISTS a n TYPE minmax", "DROP COLUMN n"], undefined],
  [["DROP INDEX b"], "No index u.b exists at this point."],
  [["DROP INDEX IF EXISTS b"], undefined],
  [["ADD INDEX b n TYPE minmax, DROP INDEX a"], undefined],
  [
    ["ADD INDEX b n TYPE minmax, DROP INDEX a", "DROP INDEX a"],
    "No index u.a exists at this point.",
  ],
  [
    ["ADD INDEX b file('x') TYPE minmax"],
    "Migrations cannot reach outside their database",
  ],
  [["ADD INDEX b n IN d TYPE minmax"], "table or column after IN"],
])("follows the indexes of a table in %j", ([alters, reason]) =>
  Effect.gen(function* () {
    const checked = validateReplay(
      yield* steps([
        "CREATE TABLE u (id UInt32, n UInt32, d Date, INDEX a d TYPE minmax) ENGINE=MergeTree ORDER BY id",
        ...alters.map((alter) => "ALTER TABLE u " + alter),
      ]),
    );
    if (!reason) return yield* checked;
    expect((yield* Effect.flip(checked)).message).toContain(reason);
  }),
);

it.effect.each<readonly [readonly string[], string | undefined]>([
  [["DROP COLUMN d"], "Column u.d is used by the table TTL."],
  [["REMOVE TTL", "DROP COLUMN d"], undefined],
  [["MODIFY TTL e", "DROP COLUMN d"], undefined],
  [["MODIFY TTL e", "DROP COLUMN e"], "Column u.e is used by the table TTL."],
  [["MODIFY COLUMN n TTL e", "DROP COLUMN e"], "used by the TTL of n."],
  [
    ["MODIFY COLUMN n TTL e", "MODIFY COLUMN n REMOVE TTL", "DROP COLUMN e"],
    undefined,
  ],
  [["MODIFY COLUMN x TTL e"], "No column u.x exists at this point."],
  [["MODIFY TTL d TO DISK 'cold'"], "Not supported: TTL TO DISK (cold)."],
  [["MODIFY TTL d + dictGet('a', 'b', n)"], "outside their database"],
  [["MODIFY COLUMN n TTL d + dictGet('a', 'b', n)"], "outside their database"],
  [["MODIFY COLUMN n TTL e FIRST"], "Not supported: a new position (n)."],
  [["MODIFY COLUMN n TTL e AFTER id"], "Not supported: a new position (n)."],
  [
    ["MODIFY COLUMN n TTL e COMMENT 'x'"],
    "Not supported: COMMENT and TTL in one statement (n).",
  ],
  [
    ["MODIFY COLUMN n TTL e CODEC(ZSTD)"],
    "Not supported: CODEC and TTL in one statement (n).",
  ],
])("follows the TTLs of a table in %j", ([alters, reason]) =>
  Effect.gen(function* () {
    const checked = validateReplay(
      yield* steps([
        "CREATE TABLE u (id UInt32, n UInt32, d Date, e Date) ENGINE=MergeTree ORDER BY id TTL d",
        ...alters.map((alter) => "ALTER TABLE u " + alter),
      ]),
    );
    if (!reason) return yield* checked;
    expect((yield* Effect.flip(checked)).message).toContain(reason);
  }),
);

it.effect.each<readonly [string, string | undefined]>([
  ["MODIFY COLUMN n CODEC(Delta, ZSTD(3))", undefined],
  ["MODIFY COLUMN n CODEC(LZ4) COMMENT 'x'", undefined],
  ["MODIFY COLUMN n COMMENT 'x' CODEC(LZ4)", undefined],
  ["MODIFY COLUMN n COMMENT 'CODEC(LZ4) TTL d'", undefined],
  ["COMMENT COLUMN n 'x'", undefined],
  ["COMMENT COLUMN a 'x'", undefined],
  ["MODIFY COMMENT 'x'", undefined],
  ["MODIFY COLUMN x CODEC(LZ4)", "No column u.x exists at this point."],
  ["COMMENT COLUMN x 'x'", "No column u.x exists at this point."],
  [
    "MODIFY COLUMN n CODEC(LZ4) TTL d",
    "Not supported: CODEC and TTL in one statement (n).",
  ],
  [
    "MODIFY COLUMN n COMMENT 'x' TTL d",
    "Not supported: COMMENT and TTL in one statement (n).",
  ],
  ["MODIFY COLUMN n CODEC(LZ4) FIRST", "Not supported: a new position (n)."],
  [
    "MODIFY COLUMN n CODEC(LZ4) STATISTICS(uniq)",
    "Not supported: STATISTICS (n).",
  ],
  [
    "MODIFY COLUMN n CODEC(LZ4), MODIFY COLUMN n COMMENT 'x'",
    "One ALTER TABLE cannot change n twice.",
  ],
  [
    "COMMENT COLUMN n 'x' INTO OUTFILE 'y'",
    "COMMENT COLUMN supports one unquoted column without options",
  ],
  [
    "MODIFY COLUMN n CODEC(LZ4) INTO OUTFILE 'y'",
    "Migrations cannot reach outside their database: INTO OUTFILE.",
  ],
])("checks a codec or comment change in %s", ([change, reason]) =>
  Effect.gen(function* () {
    const checked = Effect.flatMap(
      steps([
        // Nothing here affects what a view reads.
        "CREATE TABLE u (id UInt32, n UInt32, d Date, a UInt32 ALIAS n) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE w (n UInt32) ENGINE=MergeTree ORDER BY n",
        "CREATE MATERIALIZED VIEW v TO w AS SELECT n FROM u",
        "ALTER TABLE u " + change,
      ]),
      validateReplay,
    );
    if (!reason) return yield* checked;
    expect(String(yield* Effect.flip(checked))).toContain(reason);
  }),
);

it.effect.each(["w COMMENT COLUMN n 'x'", "v MODIFY COMMENT 'x'"])(
  "refuses ALTER TABLE %s, which names no table here",
  (change) =>
    Effect.gen(function* () {
      const input = yield* steps([
        "CREATE TABLE s (n UInt32) ENGINE=MergeTree ORDER BY n",
        "CREATE TABLE t (n UInt32) ENGINE=MergeTree ORDER BY n",
        "CREATE MATERIALIZED VIEW v TO t AS SELECT n FROM s",
        "ALTER TABLE " + change,
      ]);
      for (const validate of [validateReplay, validateDeployment])
        expect(String(yield* Effect.flip(validate(input)))).toContain(
          "No table " + change[0] + " exists at this point.",
        );
    }),
);

const queried = "ALTER TABLE v MODIFY QUERY SELECT ";
it.effect.each<readonly [readonly string[], string | undefined]>([
  [[queried + "id, n FROM e WHERE n > 1"], undefined],
  // The new query decides what later statements may change.
  [[queried + "id FROM e", "ALTER TABLE e DROP COLUMN n"], undefined],
  [["ALTER TABLE e DROP COLUMN n"], "Dependent materialized view v"],
  [
    [queried + "id, k AS n FROM e", "ALTER TABLE e DROP COLUMN k"],
    "Dependent materialized view v",
  ],
  [[queried + "id, n FROM f", "ALTER TABLE e DROP COLUMN n"], undefined],
  [
    [queried + "id, n FROM f", "ALTER TABLE f DROP COLUMN n"],
    "Dependent materialized view v",
  ],
  [
    [queried + "id, n FROM f", "ALTER TABLE t DROP COLUMN n"],
    "Dependent materialized view v",
  ],
  [["DROP VIEW v", queried + "id FROM e"], "No materialized view v exists"],
  [
    ["ALTER TABLE e MODIFY QUERY SELECT 1"],
    "No materialized view e exists at this point.",
  ],
  [
    [queried + "id, n FROM v"],
    "Name a table instead of the materialized view v",
  ],
  [[queried + "1 AS id"], "SELECT without a source table"],
  [[queried + "id FROM file('x')"], "table function (file)"],
  [[queried + "id FROM e INTO OUTFILE 'x'"], "outside their database"],
  [[queried + "id FROM e FINAL"], "FINAL"],
  [
    [queried + "id FROM e SETTINGS max_threads = 1"],
    "SETTINGS is only supported on CREATE TABLE",
  ],
  [["ALTER TABLE v MODIFY QUERY"], "is not supported"],
  [["ALTER TABLE v MODIFY QUERY SELECT id FRM e"], "Syntax error"],
])("follows the query of a view in %j", ([changes, reason]) =>
  Effect.gen(function* () {
    const checked = Effect.flatMap(
      steps([
        "CREATE TABLE e (id UInt32, n UInt32, k UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE f (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE t (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW v TO t AS SELECT id, n FROM e",
        ...changes,
      ]),
      validateReplay,
    );
    if (!reason) return void (yield* checked);
    expect(String(yield* Effect.flip(checked))).toContain(reason);
  }),
);

const hourly = (rest: string) =>
  "CREATE MATERIALIZED VIEW r REFRESH EVERY 1 HOUR " + rest;
const append = hourly("APPEND TO t EMPTY AS SELECT id, n FROM e");
it.effect.each<readonly [readonly string[], string | undefined]>([
  [[append], undefined],
  [[hourly("APPEND TO t AS SELECT id, n FROM e FINAL")], undefined],
  // It reads the stored table, so these are there.
  [[hourly("APPEND TO t AS SELECT id, n FROM e PREWHERE n > 1")], undefined],
  [[hourly("APPEND TO t AS SELECT id, e._part_offset AS n FROM e")], undefined],
  [[hourly("APPEND TO t AS SELECT max(id) AS id, 1 AS n FROM t")], undefined],
  [
    [hourly("SETTINGS refresh_retries = 3 APPEND TO t AS SELECT id FROM e")],
    undefined,
  ],
  [
    [hourly("SETTINGS all_replicas = 1 APPEND TO t AS SELECT id FROM e")],
    "REFRESH SETTINGS (all_replicas)",
  ],
  [
    [hourly("DEPENDS ON db.a APPEND TO t AS SELECT id FROM e")],
    "database qualifier (db)",
  ],
  [
    [
      "CREATE MATERIALIZED VIEW r REFRESH AFTER 1 HOUR DEPENDS ON a APPEND TO t AS SELECT id FROM e",
    ],
    "DEPENDS ON with REFRESH AFTER",
  ],
  [[hourly("APPEND TO t AS SELECT 1 AS id")], "SELECT without a source table"],
  [[hourly("APPEND TO t AS SELECT id FROM url('x')")], "table function (url)"],
  [[append, "ALTER TABLE e DROP COLUMN n"], "Dependent materialized view r"],
  [[append, "DROP TABLE t"], "Dependent materialized view r"],
  [[append, "RENAME TABLE e TO f"], "Dependent materialized view r"],
  [
    [
      append,
      "ALTER TABLE r MODIFY QUERY SELECT id FROM e FINAL",
      "ALTER TABLE e DROP COLUMN n",
    ],
    undefined,
  ],
  [
    [
      append,
      "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY SETTINGS refresh_retries = 1 APPEND",
      // The query is still the same.
      "ALTER TABLE e DROP COLUMN n",
    ],
    "Dependent materialized view r",
  ],
  [
    [append, "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY"],
    "ClickHouse cannot change APPEND in place. Drop the view and create it again.",
  ],
  [
    [
      append,
      "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY APPEND, MODIFY COMMENT 'x'",
    ],
    "MODIFY REFRESH must be in a statement of its own.",
  ],
  [
    [
      append,
      "ALTER TABLE r MODIFY COMMENT 'x', MODIFY REFRESH EVERY 1 DAY SETTINGS refresh_retries = 1 APPEND",
    ],
    "not refresh_retries",
  ],
  [
    [
      append,
      "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY SETTINGS alter_sync = 2 APPEND",
    ],
    "REFRESH SETTINGS (alter_sync)",
  ],
  [
    [
      append,
      "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY APPEND SETTINGS alter_sync = 2",
    ],
    "MODIFY REFRESH supports no SETTINGS after APPEND",
  ],
  ...["all_replicas", "refresh_retries"].flatMap(
    (name): [readonly string[], string][] => [
      [
        [
          append,
          `ALTER TABLE r MODIFY REFRESH EVERY 1 DAY SETTINGS ${name} = DEFAULT APPEND`,
        ],
        `REFRESH SETTINGS with DEFAULT (${name})`,
      ],
      [
        [hourly(`SETTINGS ${name} = DEFAULT APPEND TO t AS SELECT id FROM e`)],
        `REFRESH SETTINGS with DEFAULT (${name})`,
      ],
    ],
  ),
  [
    [hourly("SETTINGS param_foo = 1 APPEND TO t AS SELECT id FROM e")],
    "REFRESH SETTINGS (param_*)",
  ],
  [
    [
      append,
      "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY SETTINGS param_foo = 1 APPEND",
    ],
    "REFRESH SETTINGS (param_*)",
  ],
  // The drop frees the column that the view read.
  [[append, "DROP VIEW IF EXISTS r", "ALTER TABLE e DROP COLUMN n"], undefined],
  [
    [append, "ALTER TABLE e ADD COLUMN x UInt8, DROP COLUMN n"],
    "Dependent materialized view r",
  ],
  [
    [append, "DROP VIEW r", "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY APPEND"],
    "No view r with REFRESH exists at this point.",
  ],
  [
    [
      "CREATE MATERIALIZED VIEW r TO t AS SELECT id, n FROM e",
      "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY APPEND",
    ],
    "No view r with REFRESH exists at this point.",
  ],
])("reviews a view that refreshes in %j", ([changes, reason]) =>
  Effect.gen(function* () {
    const checked = Effect.flatMap(
      steps([
        "CREATE TABLE e (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE t (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
        ...changes,
      ]),
      validateReplay,
    );
    if (!reason) return void (yield* checked);
    expect(String(yield* Effect.flip(checked))).toContain(reason);
  }),
);

const replace = hourly("TO t EMPTY AS SELECT id, n FROM e");
const incremental = "CREATE MATERIALIZED VIEW w TO t AS SELECT id, n FROM e";
const undone =
  "View r replaces t on every refresh, which can undo this change. Drop the view first, then create it again.";
const deletes =
  "View r replaces t on every refresh and would delete the rows that w writes.";
const unseen = "Refreshed rows of t do not reach incremental views, such as w";
const second =
  "CREATE TABLE u (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id";
it.effect.each<readonly [readonly string[], string | undefined]>([
  [[replace], undefined],
  // It can read its own table.
  [[hourly("TO t EMPTY AS SELECT max(id) AS id, 1 AS n FROM t")], undefined],
  ...[
    "ALTER TABLE t ADD COLUMN x UInt8",
    "ALTER TABLE t DROP COLUMN n",
    "ALTER TABLE t RENAME COLUMN n TO m",
    "ALTER TABLE t MODIFY COLUMN n UInt64",
    "ALTER TABLE t MODIFY COLUMN n CODEC(ZSTD)",
    "ALTER TABLE t COMMENT COLUMN n 'x'",
    "ALTER TABLE t MODIFY COMMENT 'x'",
    "ALTER TABLE t ADD INDEX i n TYPE minmax",
    "ALTER TABLE t MODIFY TTL toDate(n)",
    "ALTER TABLE t MODIFY SETTING ttl_only_drop_parts = 1",
    "ALTER TABLE t RESET SETTING ttl_only_drop_parts",
    "ALTER TABLE t ADD COLUMN x UInt8, ADD COLUMN y UInt8",
    "INSERT INTO t VALUES (1, 1)",
    "DROP TABLE t",
    "DROP TABLE IF EXISTS t",
    "RENAME TABLE t TO u",
  ].flatMap((sql): [readonly string[], string | undefined][] => [
    [[replace, sql], undone],
    ...(/n UInt64|RESET|IF EXISTS/.test(sql)
      ? []
      : ([[[replace, "DROP VIEW r", sql], undefined]] as [
          readonly string[],
          undefined,
        ][])),
  ]),
  [
    [
      replace,
      "DROP VIEW r",
      "ALTER TABLE t ADD COLUMN x UInt8",
      replace,
      "ALTER TABLE t ADD COLUMN y UInt8",
    ],
    undone,
  ],
  // Another table stays free.
  [[replace, "ALTER TABLE e ADD COLUMN x UInt8"], undefined],
  [[replace, incremental], deletes],
  [[incremental, replace], deletes],
  [[replace, append.replace("VIEW r", "VIEW w")], deletes],
  [[append.replace("VIEW r", "VIEW w"), replace], deletes],
  [[replace, replace.replace("VIEW r", "VIEW w")], "would delete the rows"],
  [[incremental, "DROP VIEW w", replace], undefined],
  ...(
    [
      ["SELECT id, n FROM t", unseen],
      ["SELECT e.id, t.n FROM e JOIN t ON e.id = t.id", undefined],
    ] as const
  ).flatMap(([query, reason]): [readonly string[], string | undefined][] => {
    const reader = "CREATE MATERIALIZED VIEW w TO u AS " + query;
    return [
      [[second, replace, reader], reason],
      [[second, reader, replace], reason],
    ];
  }),
  [
    [
      second,
      replace,
      "CREATE MATERIALIZED VIEW w TO u AS SELECT id, n FROM e",
      "ALTER TABLE w MODIFY QUERY SELECT id, n FROM t",
    ],
    unseen,
  ],
  [
    [
      second,
      replace,
      "CREATE MATERIALIZED VIEW w REFRESH EVERY 1 HOUR DEPENDS ON r APPEND TO u AS SELECT id, n FROM t",
    ],
    undefined,
  ],
  [[replace, "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY"], undefined],
  [[replace, "ALTER TABLE r MODIFY QUERY SELECT id FROM e FINAL"], undefined],
  [
    [replace, "ALTER TABLE r MODIFY REFRESH EVERY 1 DAY APPEND"],
    "ClickHouse cannot change APPEND in place",
  ],
  [
    [
      "CREATE TABLE m (id UInt32, n UInt32) ENGINE=Memory",
      replace.replace("TO t", "TO m"),
    ],
    "A view that replaces its table needs a MergeTree table.",
  ],
  [[replace.replace("TO t", "TO gone")], "No table gone exists at this point."],
  // The parser reads a view called append here. Clickbox reads the clause.
  [
    [hourly("DEPENDS ON append TO t EMPTY AS SELECT id, n FROM e")],
    "Cannot read the clauses of this view.",
  ],
])("reviews a view that replaces its table in %j", ([changes, reason]) =>
  Effect.gen(function* () {
    const all = yield* steps([
      "CREATE TABLE e (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE t (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
      ...changes,
    ]);
    for (const validate of [validateReplay, validateDeployment]) {
      const checked = validate(all);
      if (!reason) yield* checked;
      else expect(String(yield* Effect.flip(checked))).toContain(reason);
    }
  }),
);

it.effect("replacing the rows of a table is destructive", () =>
  Effect.gen(function* () {
    const table =
      "CREATE TABLE t (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id";
    const impact = (statements: readonly string[], same = true) =>
      Effect.gen(function* () {
        const all = (yield* steps([
          table.replace("TABLE t", "TABLE e"),
          ...statements,
        ])).map((step, i, list) => ({
          ...step,
          path: (same || i < list.length - 1 ? "a" : "b") + "/" + i,
        }));
        const { approval, dataImpact } = classify(
          all.at(-1)!,
          yield* validateDeployment(all),
        );
        return [approval, dataImpact];
      });
    const safe = [false, "none"];
    const destructive = [true, "destructive"];
    // The same migration created the table, so it is empty.
    expect(yield* impact([table, replace])).toEqual(safe);
    expect(yield* impact([table, replace.replace(" EMPTY", "")])).toEqual([
      true,
      "none",
    ]);
    expect(yield* impact([table, replace], false)).toEqual(destructive);
    expect(
      yield* impact([table.replace("TABLE", "TABLE IF NOT EXISTS"), replace]),
    ).toEqual(destructive);
    expect(
      yield* impact([table, "INSERT INTO t VALUES (1, 1)", replace]),
    ).toEqual(destructive);
    expect(yield* impact([table, incremental, "DROP VIEW w", replace])).toEqual(
      destructive,
    );
    expect(yield* impact([table, replace, "DROP VIEW r", replace])).toEqual(
      destructive,
    );
    expect(yield* impact([table, replace, "DROP VIEW r"])).toEqual([
      true,
      "none",
    ]);
    // The token of schema push contains this, so it must stay the same.
    const generated = (yield* steps([
      table.replace("TABLE t", "TABLE e"),
      table,
      replace,
    ])).map((step, i) => ({ ...step, path: "migration.sql#0000000" + i }));
    const reviewed = yield* validateDeployment(generated);
    expect(classify(generated[2]!, reviewed)).toMatchObject({
      approval: true,
      dataImpact: "destructive",
    });
  }),
);

it.effect("a view that refreshes at once needs approval", () =>
  Effect.gen(function* () {
    const all = yield* steps([
      "CREATE TABLE e (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE t (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
      append,
      append.replace("VIEW r", "VIEW now").replace(" EMPTY", ""),
      "ALTER TABLE now MODIFY QUERY SELECT id FROM e",
      "DROP VIEW now",
      "DROP VIEW IF EXISTS r",
      "DROP VIEW IF EXISTS r",
    ]);
    const reviewed = yield* validateReplay(all);
    expect([...reviewed.refreshing.values()]).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    // Only the last statement has nothing to drop.
    expect([...reviewed.absent]).toEqual(["7"]);
    expect(all.map((s) => classify(s, reviewed).approval)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      false,
    ]);
  }),
);

// Whether each statement sets a TTL that needs approval. Undefined: no TTL.
it.effect.each<readonly [readonly string[], boolean | undefined]>([
  [["ALTER TABLE t ADD COLUMN x UInt8 DEFAULT after TTL d"], true],
  [["ALTER TABLE t ADD COLUMN x UInt8 DEFAULT ttl"], undefined],
  [["ALTER TABLE t ADD COLUMN x UInt8 DEFAULT 1 AFTER after"], undefined],
  [["ALTER TABLE t ADD COLUMN x UInt8 DEFAULT 1 AFTER `after`;"], undefined],
  [["ALTER TABLE t ADD COLUMN x UInt8 DEFAULT 1 AFTER after.k"], undefined],
  [["ALTER TABLE t ADD COLUMN ttl2 UInt8 TTL d FIRST"], true],
  [["ALTER TABLE t MODIFY TTL d"], true],
  [["ALTER TABLE t REMOVE TTL"], undefined],
  [["ALTER TABLE t MODIFY COLUMN after TTL d"], true],
  [["ALTER TABLE t MODIFY COLUMN after REMOVE TTL"], undefined],
  [
    [
      "CREATE TABLE u (id UInt32, d Date) ENGINE=MergeTree ORDER BY id",
      "ALTER TABLE u MODIFY TTL d",
    ],
    false,
  ],
  [
    [
      "/* existing */ CREATE TABLE IF NOT EXISTS t (id UInt32, d Date) ENGINE=MergeTree ORDER BY id",
      "ALTER TABLE t ADD COLUMN x UInt8 TTL d",
    ],
    true,
  ],
  [
    [
      "CREATE TABLE IF NOT EXISTS u (id UInt32, d Date) ENGINE=MergeTree ORDER BY id",
      "ALTER TABLE u ADD COLUMN x UInt8 TTL d",
    ],
    true,
  ],
  [
    [
      "CREATE TABLE u (id UInt32, d Date) ENGINE=MergeTree ORDER BY id",
      "RENAME TABLE u TO w",
      "ALTER TABLE w ADD COLUMN x UInt8 TTL d",
    ],
    false,
  ],
])("finds the TTL that a statement sets in %j", ([later, approval]) =>
  Effect.gen(function* () {
    const all = [
      ...(yield* steps([
        "CREATE TABLE t (id UInt32, d Date, after UInt8, `after.k` UInt8, ttl UInt8) ENGINE=MergeTree ORDER BY id",
      ])).map((step) => ({ ...step, path: "first/0" })),
      ...(yield* steps(later)).map((step, i) => ({
        ...step,
        path: "second/" + i,
      })),
    ];
    const { expiring } = yield* validateReplay(all);
    expect(expiring.get(all.at(-1)!.path)).toBe(approval);
  }),
);

it.effect("columns are free once nothing uses them", () =>
  Effect.gen(function* () {
    const input = yield* steps([
      used,
      ...[
        "MODIFY COLUMN f UInt32",
        "MODIFY COLUMN n UInt16 DEFAULT 2",
        "RENAME COLUMN n TO k",
        "DROP COLUMN m",
        "MODIFY COLUMN x UInt8 DEFAULT 3",
        "MODIFY COLUMN k UInt32",
        "DROP COLUMN k",
      ].map((alter) => "ALTER TABLE t " + alter),
    ]);
    yield* validateReplay(input);
  }),
);

it.effect("a projection of every column prevents renames, not drops", () =>
  Effect.gen(function* () {
    const history = (projection: string, alter: string) =>
      steps([
        `CREATE TABLE t (id UInt32, s String, PROJECTION j (${projection})) ENGINE=MergeTree ORDER BY id`,
        "ALTER TABLE t " + alter,
      ]);
    const star = "SELECT * ORDER BY id";
    expect(
      (yield* Effect.flip(
        validateReplay(yield* history(star, "RENAME COLUMN s TO z")),
      )).message,
    ).toBe(
      "1: Unsupported embedded replay. Column t.s is used by PROJECTION j.",
    );
    yield* validateReplay(yield* history(star, "DROP COLUMN s"));
    yield* validateReplay(
      yield* history("SELECT id, count(*) GROUP BY id", "RENAME COLUMN s TO z"),
    );
  }),
);

const sources = [
  "CREATE TABLE e (id UInt32, k UInt32, v UInt64, extra String) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE u (id UInt32, w UInt64, extra String) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE ids (id UInt32) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE d (id UInt32, total UInt64, spare String) ENGINE=MergeTree ORDER BY id",
];
const to = (query: string) => "CREATE MATERIALIZED VIEW v TO d AS " + query;
const joined = to(
  "WITH recent AS (SELECT id, sum(v) AS s FROM e WHERE k > 1 GROUP BY id) SELECT recent.id AS id, s + u.w AS total FROM recent LEFT JOIN u ON u.id = recent.id WHERE recent.id IN (SELECT id FROM ids)",
);
const blocked =
  "Dependent materialized view v must be removed or replaced first.";
it.effect.each<readonly [string, string, string | undefined]>([
  ["a column read inside WITH", "ALTER TABLE e DROP COLUMN k", blocked],
  [
    "a renamed column inside WITH",
    "ALTER TABLE e RENAME COLUMN v TO n",
    blocked,
  ],
  [
    "a widened column",
    "ALTER TABLE u MODIFY COLUMN w UInt64 DEFAULT 1",
    blocked,
  ],
  ["a joined column", "ALTER TABLE u DROP COLUMN w", blocked],
  ["a joined table", "DROP TABLE u", blocked],
  ["a table after IN", "RENAME TABLE ids TO keys", blocked],
  ["the destination", "DROP TABLE d", blocked],
  ["a written column", "ALTER TABLE d RENAME COLUMN total TO sum", blocked],
  [
    "a name the query already uses",
    "ALTER TABLE u ADD COLUMN s String",
    blocked,
  ],
  [
    "an unused column of the source",
    "ALTER TABLE e DROP COLUMN extra",
    undefined,
  ],
  ["an unused joined column", "ALTER TABLE u DROP COLUMN extra", undefined],
  [
    "an unwritten destination column",
    "ALTER TABLE d DROP COLUMN spare",
    undefined,
  ],
  ["a new unrelated column", "ALTER TABLE e ADD COLUMN note String", undefined],
  [
    "a rename to a name the query already uses",
    "ALTER TABLE e RENAME COLUMN extra TO s",
    blocked,
  ],
  [
    "a rename to an unused name",
    "ALTER TABLE e RENAME COLUMN extra TO note",
    undefined,
  ],
])("a view with WITH, JOIN and IN guards %s", ([, change, reason]) =>
  Effect.gen(function* () {
    const input = yield* steps([...sources, joined, change]);
    const result = yield* Effect.result(validateReplay(input));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(reason && expect.stringContaining(reason));
    // Removing the view first always allows the change.
    yield* validateReplay(
      yield* steps([...sources, joined, "DROP VIEW v", change]),
    );
  }),
);

it.effect.each<readonly [string, string, string, boolean]>([
  [
    "a source column that the destination has",
    "SELECT * FROM ids",
    "ALTER TABLE ids ADD COLUMN total UInt64",
    true,
  ],
  [
    "a source column that the destination lacks",
    "SELECT * FROM ids",
    "ALTER TABLE ids ADD COLUMN note UInt64",
    false,
  ],
  [
    "a source column beside named outputs",
    "SELECT id, count() FROM ids GROUP BY id",
    "ALTER TABLE ids ADD COLUMN total UInt64",
    false,
  ],
  [
    "a destination column that the source has",
    "SELECT * FROM e",
    "ALTER TABLE d ADD COLUMN extra String",
    true,
  ],
  [
    "a destination column that a subquery names",
    "SELECT * FROM (SELECT id, id + 1 AS next FROM ids)",
    "ALTER TABLE d ADD COLUMN next UInt64",
    true,
  ],
  [
    "a destination column that the view returns",
    "SELECT id, id + 1 AS next FROM ids",
    "ALTER TABLE d ADD COLUMN next UInt64",
    true,
  ],
  [
    "a destination column with a new name",
    "SELECT * FROM e",
    "ALTER TABLE d ADD COLUMN note UInt64",
    false,
  ],
  [
    "a renamed destination column that the view returns",
    "SELECT id, id + 1 AS next FROM ids",
    "ALTER TABLE d RENAME COLUMN spare TO next",
    true,
  ],
])("a view must not start to write %s", ([, query, change, refused]) =>
  Effect.gen(function* () {
    const input = yield* steps([...sources, to(query), change]);
    const result = yield* Effect.result(validateReplay(input));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(refused ? expect.stringContaining(blocked) : undefined);
  }),
);

// Why ClickHouse would create the last view and then refuse its inserts.
const brokenView = (statements: readonly string[]) =>
  Effect.map(
    Effect.flatMap(steps(statements), validateReplay),
    (views) => [...views.values()].at(-1)?.broken,
  );
const lookup = "id NOT IN (SELECT id FROM ";
it.effect.each<readonly [string, string | undefined]>([
  [lookup + "u PREWHERE id > 0)", "PREWHERE"],
  [
    lookup + "u AS a FINAL SAMPLE 1 WHERE a._part = '')",
    "FINAL, SAMPLE, _part",
  ],
  [lookup + "ids JOIN u USING (id) PREWHERE id > 0)", "PREWHERE"],
  ["_part_offset > 0", "_part_offset"],
  ["_row_exists", undefined],
  [
    "id IN (WITH u AS (SELECT id FROM u PREWHERE id > 0) SELECT id FROM u)",
    "PREWHERE",
  ],
  ["s._part != '' AND id IN (SELECT 1 AS _part)", "_part"],
  ["EXISTS (SELECT 1 FROM ids WHERE ids.id = s._part_offset)", "_part_offset"],
  ["id IN (SELECT 1 FROM (SELECT 1 AS a) WHERE _part != '')", "_part"],
  ["lower(_part AS _part) != ''", "_part"],
  // A Memory table has no _part, so the name belongs to the outer query.
  ["EXISTS (SELECT 1 FROM memory WHERE _part != '')", "_part"],
  ["id IN (SELECT _part FROM (SELECT _part FROM u))", "_part"],
  ["id IN (WITH lower(_part) AS _part SELECT 1 WHERE _part != '')", "_part"],
  // The query gives the name to something else.
  ["id IN (SELECT _part FROM (SELECT id AS _part FROM u))", undefined],
  [
    "id IN (WITH u2 AS (SELECT id AS _part FROM u) SELECT _part FROM u2)",
    undefined,
  ],
  ["id IN (WITH 1 AS _part SELECT _part)", undefined],
  // These read another table.
  ["id IN (1, 2) AND (id, 1) IN ((1, 1), (2, 1))", undefined],
  [
    lookup + "ids FINAL SAMPLE 1 PREWHERE id > 0 WHERE ids._part = '')",
    undefined,
  ],
  [lookup + "declared WHERE _table = '')", undefined],
  [
    "id IN (WITH u AS (SELECT id FROM ids) SELECT id FROM u PREWHERE id > 0)",
    undefined,
  ],
  [lookup + "ids AS a WHERE a._part = '')", undefined],
])("a view reads its own source with %s", ([condition, refused]) =>
  Effect.gen(function* () {
    const broken = yield* brokenView([
      "CREATE TABLE u (id UInt32, _row_exists UInt8) ENGINE=MergeTree ORDER BY id",
      sources[2]!,
      "CREATE TABLE memory (id UInt32) ENGINE=Memory",
      "CREATE TABLE declared (id UInt32, _table String) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE d (id UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM u AS s WHERE " +
        condition,
    ]);
    expect(broken).toEqual(
      refused &&
        expect.stringContaining(
          "A view cannot use " + refused + " on its source table u, because",
        ),
    );
  }),
);

it.effect("adding a column that is already there changes no view", () =>
  Effect.gen(function* () {
    const add = (options: string) =>
      steps([
        ...sources,
        to("SELECT id, count() AS total FROM ids GROUP BY id"),
        `ALTER TABLE d ADD COLUMN ${options}total UInt64`,
      ]);
    yield* validateReplay(yield* add("IF NOT EXISTS "));
    expect(
      String(yield* Effect.flip(validateReplay(yield* add("")))),
    ).toContain("Column d.total already exists at this point.");
  }),
);

it.effect.each(["MATERIALIZED id + 1", "DEFAULT id + 1", "ALIAS id + 1"])(
  "a view must not start to write a column with %s",
  (computed) =>
    Effect.gen(function* () {
      const history = [
        "CREATE TABLE c (id UInt32, extra UInt32 " +
          computed +
          ") ENGINE=MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW v TO c AS SELECT * FROM ids WHERE id NOT IN (SELECT id FROM u INTERSECT SELECT id FROM e)",
      ];
      const add = (name: string) =>
        steps([
          ...sources,
          ...history,
          "ALTER TABLE ids ADD COLUMN " + name + " UInt32",
        ]);
      expect(
        String(yield* Effect.flip(validateReplay(yield* add("extra")))),
      ).toContain(blocked);
      yield* validateReplay(yield* add("other"));
    }),
);

it.effect.each<readonly [string, string, boolean]>([
  ["SELECT id, y AS total FROM c", "b UInt8 DEFAULT 8", true],
  ["SELECT id, x AS total FROM c", "b REMOVE DEFAULT", true],
  ["SELECT id FROM c", "b UInt8 DEFAULT 8", false],
  ["SELECT id, y AS total FROM c", "other UInt8 DEFAULT 8", false],
])("a view with %s and a change to %s", ([query, change, refused]) =>
  Effect.gen(function* () {
    const input = yield* steps([
      ...sources,
      "CREATE TABLE c (id UInt32, b UInt8 DEFAULT 3, other UInt8, x UInt8 ALIAS b + 1, y UInt8 MATERIALIZED x + 1) ENGINE=MergeTree ORDER BY id",
      to(query),
      "ALTER TABLE c MODIFY COLUMN " + change,
    ]);
    const result = yield* Effect.result(validateReplay(input));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(refused ? expect.stringContaining(blocked) : undefined);
  }),
);

const ephemeral = (columns: string) =>
  `CREATE TABLE raw (id UInt32, line UInt32 EPHEMERAL, ${columns}) ENGINE=MergeTree ORDER BY id`;
it.effect.each<readonly [string, string, string | undefined]>([
  ["SELECT line AS id FROM raw", "n UInt8", "raw.line"],
  ["SELECT b AS id FROM raw", "a UInt32 ALIAS line, b UInt32 ALIAS a", "raw.b"],
  [
    "SELECT id FROM ids WHERE id IN (SELECT line FROM raw)",
    "n UInt8",
    "raw.line",
  ],
  [
    "SELECT id FROM ids JOIN raw AS r USING (id) WHERE r.`line` = 1",
    "n UInt8",
    "raw.line",
  ],
  ["SELECT n AS id FROM raw", "n UInt32 MATERIALIZED line", undefined],
  [
    "SELECT b AS id FROM raw",
    "n UInt32 MATERIALIZED line, b UInt32 ALIAS n",
    undefined,
  ],
  ["SELECT n AS id FROM raw", "n UInt32 DEFAULT line", undefined],
  ["SELECT id FROM raw", "a UInt32 ALIAS line", undefined],
])("%s with %s", ([query, columns, missing]) =>
  Effect.gen(function* () {
    expect(
      yield* brokenView([...sources, ephemeral(columns), to(query)]),
    ).toEqual(
      missing && expect.stringContaining(`A view cannot read ${missing},`),
    );
  }),
);

it.effect.each([
  ["* EXCEPT (k)", "SELECT * EXCEPT"],
  ["e.* EXCEPT k", "SELECT * EXCEPT"],
  ["* REPLACE (k + 1 AS k)", "SELECT * REPLACE"],
  ["* APPLY (toString)", "SELECT * APPLY"],
  ["* EXCEPT (k) APPLY toString", "SELECT * EXCEPT, SELECT * APPLY"],
])("names the wildcard clause in %s", ([columns, clause]) =>
  Effect.gen(function* () {
    const input = yield* steps([...sources, to(`SELECT ${columns} FROM e`)]);
    expect(String(yield* Effect.flip(validateReplay(input)))).toContain(
      `Not supported: ${clause}.`,
    );
  }),
);

const fields = [
  "CREATE TABLE f (id UInt32, payload Tuple(active UInt8, user_id UInt32), n Nested(x UInt8, y UInt8), spare String) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE g (id UInt32, n Nested(x UInt8, y UInt8), spare String) ENGINE=MergeTree ORDER BY id",
];
const onto = (query: string) => "CREATE MATERIALIZED VIEW v TO g AS " + query;
const lookupField = (condition: string) =>
  onto(
    "SELECT ids.id AS id FROM ids JOIN f AS p USING (id) WHERE " + condition,
  );
it.effect.each<readonly [string, string, boolean]>([
  [lookupField("p.payload.active = 1"), "f DROP COLUMN payload", true],
  [lookupField("p.`payload.active` = 1"), "f DROP COLUMN payload", true],
  [lookupField("`p.payload.active` = 1"), "f DROP COLUMN payload", true],
  [lookupField("p.`payload.active` = 1"), "f DROP COLUMN spare", false],
  [lookupField("length(p.n.x) = 1"), "f DROP COLUMN n", true],
  [
    onto("SELECT `payload.user_id` AS id FROM f"),
    "f RENAME COLUMN payload TO data",
    true,
  ],
  [onto("SELECT id, `n.x` FROM f"), "g DROP COLUMN n", true],
  [onto("SELECT id, n.x AS `n.x` FROM f"), "g DROP COLUMN n", true],
  [onto("SELECT id, n.x FROM f"), "g DROP COLUMN spare", false],
])("%s with ALTER TABLE %s", ([view, change, refused]) =>
  Effect.gen(function* () {
    const input = yield* steps([
      ...sources,
      ...fields,
      view,
      "ALTER TABLE " + change,
    ]);
    const result = yield* Effect.result(validateReplay(input));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(refused ? expect.stringContaining(blocked) : undefined);
  }),
);

it.effect("a rename cannot take over a column of a joined table", () =>
  Effect.gen(function* () {
    const input = yield* steps([
      ...sources,
      to("SELECT e.id AS id, w AS total FROM e LEFT JOIN u ON e.id = u.id"),
      "ALTER TABLE e RENAME COLUMN extra TO w",
    ]);
    expect(String(yield* Effect.flip(validateReplay(input)))).toContain(
      blocked,
    );
  }),
);

it.effect.each([
  "CREATE TABLE u (id UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE MATERIALIZED VIEW v TO t AS SELECT id FROM s",
  "ALTER TABLE t ADD COLUMN x UInt8",
  "ALTER TABLE t MODIFY SETTING ttl_only_drop_parts = 1",
  "ALTER TABLE t RESET SETTING ttl_only_drop_parts",
])("refuses INTO OUTFILE after %s", (sql) =>
  Effect.gen(function* () {
    const create = "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id";
    const input = yield* steps([create, sql + " INTO OUTFILE 'x'"]);
    for (const validate of [validateReplay, validateDeployment])
      expect(String(yield* Effect.flip(validate(input)))).toContain(
        "Migrations cannot reach outside their database: INTO OUTFILE.",
      );
  }),
);

it.effect.each(["MODIFY SETTING compress = 1", "RESET SETTING compress"])(
  "refuses %s on a table that no migration created",
  (change) =>
    Effect.gen(function* () {
      const input = yield* steps(["ALTER TABLE t " + change]);
      for (const validate of [validateReplay, validateDeployment])
        expect(String(yield* Effect.flip(validate(input)))).toContain(
          "No table t exists at this point.",
        );
    }),
);

it.effect("names a Memory table whose settings cannot be reset", () =>
  Effect.gen(function* () {
    const input = yield* steps([
      "CREATE TABLE t (id UInt32) ENGINE = Memory SETTINGS max_rows_to_keep = 9",
      "ALTER TABLE t RESET SETTING max_rows_to_keep",
    ]);
    expect(String(yield* Effect.flip(validateReplay(input)))).toContain(
      "ClickHouse cannot reset the settings of a Memory table.",
    );
  }),
);

it.effect("a view can use a WITH query after IN", () =>
  Effect.gen(function* () {
    yield* validateReplay(
      yield* steps([
        ...sources,
        to("WITH k AS (SELECT id FROM ids) SELECT id FROM u WHERE id IN k"),
      ]),
    );
  }),
);

it.effect("a view can read a field of a qualified column", () =>
  Effect.gen(function* () {
    yield* validateReplay(
      yield* steps([
        ...sources,
        "CREATE TABLE n (id UInt32, f Tuple(id UInt32)) ENGINE=MergeTree ORDER BY id",
        to("SELECT a.id AS id FROM n AS a JOIN u ON u.id = a.f.id"),
      ]),
    );
  }),
);

it.effect.each<readonly [string, string, string]>([
  [
    to("SELECT id, w AS total FROM u"),
    "CREATE MATERIALIZED VIEW IF NOT EXISTS v TO d AS SELECT id, v AS total FROM e",
    "v already exists at this point.",
  ],
  [
    to("SELECT id, w AS total FROM u"),
    "CREATE MATERIALIZED VIEW x TO d AS SELECT id, total FROM v",
    "Name a table instead of the materialized view v.",
  ],
  [
    to("SELECT id, w AS total FROM u"),
    "CREATE MATERIALIZED VIEW x TO d AS SELECT id, v AS total FROM e WHERE id IN v",
    "Name a table instead of the materialized view v.",
  ],
  [
    to("SELECT id, w AS total FROM u"),
    "CREATE MATERIALIZED VIEW x TO d AS WITH RECURSIVE u AS (SELECT id FROM u) SELECT id FROM u",
    "Not supported: WITH RECURSIVE.",
  ],
])("refuses an ambiguous view after %s", ([first, second, reason]) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      validateReplay(yield* steps([...sources, first, second])),
    );
    expect(error.message).toBe("5: Unsupported embedded replay. " + reason);
  }),
);

it.effect("reads the names of a view with IF NOT EXISTS", () =>
  Effect.gen(function* () {
    expect(
      yield* classifyMigration(
        "CREATE MATERIALIZED VIEW IF NOT EXISTS v TO d AS SELECT id FROM e",
      ),
    ).toEqual({ kind: "view", target: "v", destination: "d" });
  }),
);

const expected =
  "Expected CREATE TABLE, ALTER TABLE ADD COLUMN, CREATE VIEW, CREATE MATERIALIZED VIEW ... TO or literal INSERT";
it.effect.each<readonly [string, string]>([
  [
    "INSERT INTO t SETTINGS async_insert=1 VALUES (1)",
    "SETTINGS is only supported on CREATE TABLE",
  ],
  // A column can share its name with a clause.
  [
    "ALTER TABLE t ADD COLUMN settings String",
    "Quote names spelled SETTINGS with backticks",
  ],
  [table(", async UInt8"), "Quote it with backticks if it is a name"],
  [
    "CREATE TABLE t ON CLUSTER c (id UInt32) ENGINE=Memory",
    "ON CLUSTER is not supported. Migrations run against one server",
  ],
  [
    "ALTER TABLE t MATERIALIZE INDEX i",
    "ALTER TABLE MATERIALIZE INDEX is not supported. " + expected,
  ],
  [
    "ALTER TABLE t MATERIALIZE TTL",
    "ALTER TABLE MATERIALIZE TTL is not supported. " + expected,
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
    "ALTER TABLE t MODIFY COLUMN s String CODEC(ZSTD)",
    "or a CODEC, COMMENT or TTL without the type",
  ],
  [
    "ALTER TABLE t COMMENT COLUMN IF EXISTS s 'x'",
    "COMMENT COLUMN supports one unquoted column without options",
  ],
  [
    "ALTER TABLE t DROP COLUMN IF EXISTS s CASCADE",
    "DROP COLUMN supports one unquoted column, and only IF EXISTS as an option",
  ],
  // Each action of a statement is checked like one of its own.
  [
    "ALTER TABLE t ADD COLUMN n UInt8, DELETE WHERE id = 1",
    "ALTER TABLE DELETE is not supported",
  ],
  [
    "ALTER TABLE t ON CLUSTER c ADD COLUMN n UInt8, DROP COLUMN s",
    "ON CLUSTER is not supported",
  ],
  [
    "ALTER TABLE db.t ADD COLUMN n UInt8, DROP COLUMN s",
    "Database qualifiers are not supported on ALTER TABLE",
  ],
  [
    "ALTER TABLE t ADD COLUMN n UInt8, DROP COLUMN s SETTINGS max_threads = 1",
    "in SETTINGS, not max_threads",
  ],
  [
    "DROP TABLE t SYNC",
    "DROP TABLE supports one unqualified table, and only IF EXISTS as an option",
  ],
  [
    "DROP VIEW IF EXISTS db.v",
    "DROP VIEW supports one unqualified view, and only IF EXISTS as an option",
  ],
  [
    "RENAME TABLE IF EXISTS t TO u",
    "RENAME TABLE supports one unqualified table without options",
  ],
  [
    "ALTER TABLE t DROP COLUMN s SETTINGS alter_sync = 0",
    "alter_sync must be 1 or 2",
  ],
  [
    "ALTER TABLE t DROP COLUMN s SETTINGS alter_sync = 2, mutations_sync = '1'",
    "mutations_sync must be 1 or 2",
  ],
  [
    "ALTER TABLE t DROP COLUMN s SETTINGS alter_sync = 2, max_threads = 1",
    "ALTER TABLE supports only alter_sync and mutations_sync in SETTINGS, not max_threads",
  ],
  [
    "ALTER TABLE t DROP COLUMN s SETTINGS `max_threads` = 1",
    "in SETTINGS, not max_threads",
  ],
  [
    "ALTER TABLE v MODIFY QUERY SELECT id FROM t SETTINGS alter_sync = 2",
    "SETTINGS is only supported on CREATE TABLE and after ALTER TABLE",
  ],
  [
    "DROP TABLE t SETTINGS alter_sync = 2",
    "SETTINGS is only supported on CREATE TABLE and after ALTER TABLE",
  ],
  [
    "ALTER TABLE t DROP COLUMN s SETTINGS alter_sync = 2 SETTINGS alter_sync = 2",
    "SETTINGS is only supported on CREATE TABLE and after ALTER TABLE",
  ],
  [
    "CREATE OR REPLACE TABLE t (id UInt32) ENGINE=Memory",
    "CREATE OR REPLACE TABLE is not supported. " + expected,
  ],
  [
    "CREATE OR REPLACE MATERIALIZED VIEW v TO t AS SELECT 1",
    "CREATE OR REPLACE MATERIALIZED is not supported. " + expected,
  ],
  [
    "CREATE MATERIALIZED VIEW IF NOT EXISTS v REFRESH EVERY 1 HOUR ENGINE=Memory AS SELECT x FROM s ORDER BY x WITH FILL FROM 1 TO 5",
    "A view with REFRESH needs an explicit TO table after its schedule",
  ],
  [
    "CREATE MATERIALIZED VIEW IF NOT EXISTS db.v TO t AS SELECT x FROM s",
    "Database qualifiers are not supported on CREATE MATERIALIZED VIEW",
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

// Each history ends in the statement to check. "absent" means that it has
// nothing to drop.
it.effect.each<readonly [readonly string[], true | "absent" | string]>([
  [["DROP TABLE IF EXISTS t"], true],
  [["DROP TABLE IF EXISTS other"], "absent"],
  [["DROP TABLE t", "DROP TABLE IF EXISTS t"], "absent"],
  [["RENAME TABLE t TO u", "DROP TABLE IF EXISTS t"], "absent"],
  [["RENAME TABLE t TO u", "DROP TABLE IF EXISTS u"], true],
  [["DROP VIEW IF EXISTS v"], "absent"],
  [["DROP VIEW IF EXISTS t"], "t is a table. Use DROP TABLE."],
  [["ALTER TABLE t DROP COLUMN IF EXISTS s"], true],
  [["ALTER TABLE t DROP COLUMN IF EXISTS s;"], true],
  [["ALTER TABLE t DROP COLUMN IF EXISTS other"], "absent"],
  // ClickHouse removes nothing here, and says nothing.
  [["ALTER TABLE t DROP COLUMN IF EXISTS nested"], "Leave out IF EXISTS"],
  [
    [
      "ALTER TABLE t DROP COLUMN nested",
      "ALTER TABLE t DROP COLUMN IF EXISTS nested",
    ],
    "absent",
  ],
  // The name of a group is taken, so nothing is added here.
  [
    [
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8)",
      "ALTER TABLE t ADD COLUMN IF NOT EXISTS n UInt8",
      "ALTER TABLE t DROP COLUMN IF EXISTS n",
    ],
    "Leave out IF EXISTS",
  ],
  [
    [
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8)",
      "ALTER TABLE t ADD COLUMN n UInt8",
      "ALTER TABLE t DROP COLUMN n",
    ],
    "t.n already exists at this point",
  ],
  // What uses n.x does not use a separate column n, but can use a field of one.
  [
    [
      "ALTER TABLE t ADD COLUMN n UInt8",
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8)",
      "ALTER TABLE t ADD COLUMN a UInt8 DEFAULT length(`n.x`)",
      "ALTER TABLE t DROP COLUMN IF EXISTS n",
    ],
    true,
  ],
  [
    [
      "ALTER TABLE t ADD COLUMN n Tuple(x UInt8)",
      "ALTER TABLE t ADD COLUMN a UInt8 DEFAULT n.x",
      "ALTER TABLE t DROP COLUMN IF EXISTS n",
    ],
    "is used by the DEFAULT expression of a",
  ],
  // A column goes before the fields of a group with its name.
  [
    [
      "ALTER TABLE t ADD COLUMN n UInt8",
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8)",
      "ALTER TABLE t DROP COLUMN IF EXISTS n",
    ],
    true,
  ],
  [
    [
      "ALTER TABLE t ADD COLUMN n UInt8",
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8)",
      "ALTER TABLE t DROP COLUMN n",
      "ALTER TABLE t DROP COLUMN IF EXISTS n",
    ],
    "Leave out IF EXISTS",
  ],
  [
    [
      "ALTER TABLE t ADD COLUMN a UInt8",
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8) DEFAULT [a]",
      "ALTER TABLE t DROP COLUMN n",
      "ALTER TABLE t DROP COLUMN IF EXISTS a",
    ],
    true,
  ],
  [
    [
      "ALTER TABLE t ADD COLUMN `n.x` Array(UInt8)",
      "ALTER TABLE t DROP COLUMN n",
      "ALTER TABLE t DROP COLUMN IF EXISTS n",
    ],
    "absent",
  ],
  [
    [
      "ALTER TABLE t DROP COLUMN s",
      "ALTER TABLE t DROP COLUMN IF EXISTS s SETTINGS alter_sync = 2",
    ],
    "absent",
  ],
  [["ALTER TABLE t DROP COLUMN IF EXISTS id"], "sorting key"],
  [["ALTER TABLE other DROP COLUMN IF EXISTS s"], "No table other exists"],
  [
    [
      "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
      "DROP VIEW IF EXISTS v",
    ],
    true,
  ],
  [
    [
      "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
      "DROP TABLE IF EXISTS v",
    ],
    "v is a materialized view. Use DROP VIEW.",
  ],
  [
    [
      "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM t",
      "DROP TABLE IF EXISTS d",
    ],
    "Dependent materialized view v must be removed",
  ],
])("knows whether there is anything to drop in %j", ([changes, expected]) =>
  Effect.gen(function* () {
    const checked = Effect.flatMap(
      steps([
        table(", s String, nested Nested(a UInt8)"),
        "CREATE TABLE d (id UInt32) ENGINE=MergeTree ORDER BY id",
        ...changes,
      ]),
      (all) =>
        Effect.map(validateReplay(all), (reviewed) => ({
          absent: reviewed.absent.has(all.at(-1)!.path),
          ...classify(all.at(-1)!, reviewed),
        })),
    );
    if (expected !== true && expected !== "absent")
      return void expect(String(yield* Effect.flip(checked))).toContain(
        expected,
      );
    const absent = expected === "absent";
    expect(yield* checked).toMatchObject({
      absent,
      approval: !absent,
      compatibility: absent ? "additive" : "breaking",
    });
  }),
);

// The settings must not become part of the change.
it.effect.each<string>([
  "ADD COLUMN x UInt8",
  "ADD COLUMN x UInt8 DEFAULT 1",
  "ADD COLUMN x UInt8 DEFAULT `settings`",
  "ADD COLUMN x UInt8 AFTER s",
  "ADD COLUMN x UInt8 FIRST",
  "ADD COLUMN x String SETTINGS (max_compress_block_size = 1)",
  "ADD INDEX i s TYPE set(0)",
  "DROP INDEX IF EXISTS i",
  "DROP COLUMN s",
  "RENAME COLUMN s TO x",
  "MODIFY COLUMN n UInt16",
  "MODIFY COLUMN n UInt8 DEFAULT 2",
  "MODIFY COLUMN n REMOVE DEFAULT",
  "MODIFY COLUMN s CODEC(ZSTD)",
  "MODIFY COLUMN s REMOVE COMMENT",
  "COMMENT COLUMN s 'x'",
  "MODIFY COMMENT 'x'",
  "MODIFY TTL d + INTERVAL 1 DAY",
  "REMOVE TTL",
  "MODIFY COLUMN s TTL d + INTERVAL 1 DAY",
  "MODIFY SETTING merge_with_ttl_timeout = 1",
  "RESET SETTING merge_with_ttl_timeout",
])("accepts how long to wait after %s", (action) =>
  Effect.gen(function* () {
    const before = table(
      ", s String COMMENT 'c', n UInt8 DEFAULT 1, d DateTime, `settings` UInt8",
      "ENGINE=MergeTree ORDER BY id TTL d + INTERVAL 1 YEAR SETTINGS merge_with_ttl_timeout = 2",
    );
    const plain = "ALTER TABLE t " + action;
    for (const tail of [
      " SETTINGS alter_sync = 2",
      " settings mutations_sync=1, alter_sync=2;",
      " SETTINGS `alter_sync` = 1",
    ]) {
      const [created, step] = yield* steps([before, plain + tail]);
      const [, same] = yield* steps([before, plain]);
      expect({ ...step, sql: "" }).toEqual({ ...same, sql: "" });
      yield* validateReplay([created!, step!]);
      yield* validateDeployment([created!, step!]);
    }
  }),
);

// Several actions in one ALTER TABLE.
const together = (actions: string) =>
  steps([
    table(
      ", a UInt8, b UInt8 DEFAULT 1, s String, d DateTime, INDEX i b TYPE minmax",
    ),
    "ALTER TABLE t " + actions,
  ]);
it.effect.each<readonly [string, readonly string[], object]>([
  [
    "ADD COLUMN x UInt8 DEFAULT 1 COMMENT 'a, DROP COLUMN b', ADD COLUMN y UInt8 DEFAULT x AFTER x",
    ["addColumn", "addColumn"],
    { compatibility: "additive", dataImpact: "none", approval: false },
  ],
  [
    "ADD COLUMN x Tuple(a UInt8, b UInt8) /* , */, DROP INDEX i, DROP COLUMN b SETTINGS alter_sync = 2, mutations_sync = 2;",
    ["addColumn", "dropIndex", "dropColumn"],
    { compatibility: "breaking", dataImpact: "destructive", approval: true },
  ],
  [
    "comment column s 'x', modify column a codec(ZSTD), modify setting merge_with_ttl_timeout = 1, merge_max_block_size = 2",
    ["commentColumn", "modifyCodec", "modifySetting"],
    { compatibility: "behavioral", approval: false },
  ],
  [
    "RENAME COLUMN a TO x, ADD COLUMN y UInt8 DEFAULT x, ADD INDEX j x TYPE minmax",
    ["renameColumn", "addColumn", "addIndex"],
    { compatibility: "breaking", dataImpact: "none", approval: false },
  ],
  [
    "MODIFY COLUMN b UInt8 DEFAULT 2, ADD COLUMN x UInt8",
    ["modifyColumn", "addColumn"],
    { approval: true },
  ],
])("reads every action of %s", ([actions, kinds, expected]) =>
  Effect.gen(function* () {
    const all = yield* together(actions);
    const reviewed = yield* validateReplay(all);
    yield* validateDeployment(all);
    const result = classify(all[1]!, reviewed);
    expect(result).toMatchObject({ kind: "alter", target: "t", ...expected });
    expect(result.actions!.map((a) => a.kind)).toEqual(kinds);
  }),
);
it.effect.each<readonly [string, string]>([
  ["ADD COLUMN x UInt8, COMMENT COLUMN x 'x'", "cannot change x twice"],
  ["RENAME COLUMN a TO x, ADD COLUMN a UInt8", "cannot change a twice"],
  ["DROP COLUMN a, ADD COLUMN a String", "cannot change a twice"],
  ["ADD COLUMN `x.a` Array(UInt8), ADD COLUMN `x` UInt8", "change x twice"],
  ["DROP INDEX i, ADD INDEX i a TYPE minmax", "cannot change INDEX i twice"],
  ["ADD COLUMN x UInt8, MODIFY TTL d", "A TTL change must be in"],
  ["MODIFY COLUMN s REMOVE TTL, DROP COLUMN a", "A TTL change must be in"],
  ["ADD COLUMN x UInt8 TTL d, ADD COLUMN y UInt8", "new column with a TTL"],
  ["ADD COLUMN x UInt8, MODIFY COLUMN a UInt16", "A type change must be in"],
  ["MODIFY COLUMN a UInt16, ADD COLUMN x UInt8", "A type change must be in"],
  ["DROP COLUMN IF EXISTS x, DROP COLUMN a", "no column t.x to drop"],
  ["ADD COLUMN x UInt8, MODIFY QUERY SELECT 1", "MODIFY QUERY must be in"],
  ["DROP COLUMN a, DROP COLUMN b", "is used by INDEX i"],
  ["DROP COLUMN a, DROP COLUMN id", "sorting key"],
  ["(ADD COLUMN x UInt8), (DROP COLUMN a)", "is not supported"],
  // A settings change takes the rest of the statement.
  [
    "MODIFY SETTING merge_with_ttl_timeout = 1, ADD COLUMN x UInt8",
    "Syntax error",
  ],
])("refuses to combine %s", ([actions, reason]) =>
  Effect.gen(function* () {
    const checked = Effect.flatMap(together(actions), validateReplay);
    expect(String(yield* Effect.flip(checked))).toContain(reason);
  }),
);
it.effect("refuses a combined setting change of a Memory table", () =>
  Effect.gen(function* () {
    const all = yield* steps([
      table("", "ENGINE=Memory"),
      "ALTER TABLE t ADD COLUMN x UInt8, MODIFY SETTING compress = 1",
    ]);
    expect(String(yield* Effect.flip(validateReplay(all)))).toContain(
      "A setting change of a Memory table must be in",
    );
  }),
);
