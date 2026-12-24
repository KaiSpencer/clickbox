import { Effect } from "effect";
import { expect, it } from "@effect/vitest";
import { parseExact } from "@clickbox/core/exact";
import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import { reads } from "./deploy.ts";
import {
  breaksView,
  columnUses,
  commentOf,
  declaredColumns,
  hasScalarSubquery,
  hidesOuterWith,
  keyColumns,
  outside,
  queryReads,
  trigger,
} from "./facts.ts";
import { describe } from "./model.ts";

const select = (sql: string) =>
  parseSql("CREATE MATERIALIZED VIEW v TO d AS " + sql).pipe(
    Effect.map((ast) => (ast as unknown as { select: unknown }).select),
  );

it.effect.each([
  ["one table", "SELECT id FROM e", ["e"], "e"],
  ["a join", "SELECT e.id FROM e JOIN u ON u.id = e.id", ["e", "u"], "e"],
  ["a comma join", "SELECT e.id FROM e, u", ["e", "u"], "e"],
  [
    "nested subqueries",
    "SELECT id FROM (SELECT id FROM (SELECT id FROM e)) AS a LEFT JOIN (SELECT id FROM u) AS b USING id",
    ["e", "u"],
    "e",
  ],
  [
    "a subquery in WHERE",
    "SELECT id FROM e WHERE id IN (SELECT id FROM u)",
    ["e", "u"],
    "e",
  ],
  [
    "a scalar WITH",
    "WITH (SELECT max(id) FROM u) AS m SELECT m FROM e",
    ["e", "u"],
    "e",
  ],
  [
    "WITH elements that read each other",
    "WITH a AS (SELECT id FROM e), b AS (SELECT id FROM a) SELECT id FROM b JOIN u USING id",
    ["e", "u"],
    "e",
  ],
  [
    "a WITH name that hides the table it reads",
    "WITH e AS (SELECT id FROM e) SELECT id FROM e",
    ["e"],
    "e",
  ],
  [
    "a name used before WITH defines it",
    "WITH a AS (SELECT id FROM b), b AS (SELECT id FROM e) SELECT id FROM a",
    ["b", "e"],
    "b",
  ],
  [
    "a nested WITH name outside its query",
    "SELECT id FROM (WITH u AS (SELECT id FROM e) SELECT id FROM u) AS s JOIN u USING id",
    ["e", "u"],
    "e",
  ],
  [
    "a WITH shared by a union",
    "WITH a AS (SELECT id FROM e) SELECT id FROM a UNION ALL SELECT id FROM a UNION ALL SELECT id FROM u",
    ["e", "u"],
    "e",
  ],
  [
    "a recursive WITH",
    "WITH RECURSIVE a AS (SELECT id FROM e UNION ALL SELECT id FROM a) SELECT id FROM a",
    ["e"],
    "e",
  ],
  [
    "a WITH that only claims to be recursive",
    "WITH RECURSIVE u AS (SELECT id FROM u) SELECT e.id FROM e JOIN u ON u.id = e.id",
    ["e", "u"],
    "e",
  ],
] as const)("finds every table read by %s", ([, sql, tables, source]) =>
  Effect.gen(function* () {
    const query = yield* select(sql);
    expect([...queryReads(query).tables].sort()).toEqual(tables);
    expect(trigger(query)).toBe(source);
  }),
);

it.effect.each([
  ["id IN u", ["u"]],
  ["id IN (u)", ["u"]],
  ["id NOT IN u", ["u"]],
  ["id GLOBAL IN u", ["u"]],
  ["in(id, u)", ["u"]],
  ["id IN (1, 2)", []],
  ["id IN a", []],
] as const)("finds the table in %s", ([condition, members]) =>
  Effect.gen(function* () {
    const query = yield* select(
      "WITH a AS (SELECT id FROM e) SELECT id FROM e WHERE " + condition,
    );
    expect([...queryReads(query).members]).toEqual(members);
  }),
);

// Checked against ClickHouse 26.3 and 26.12: inserts through a view with one of
// these queries fail, or keep working, after u gets another column.
it.effect.each([
  ["SELECT id FROM e WHERE id IN u", ["u"]],
  ["SELECT id FROM e WHERE id IN (SELECT * FROM u)", ["u"]],
  ["SELECT id FROM e WHERE id IN (SELECT u.* FROM u)", ["u"]],
  ["SELECT id FROM e WHERE id IN (SELECT COLUMNS('.') FROM u)", ["u"]],
  ["SELECT id FROM e WHERE id IN (SELECT * FROM (SELECT * FROM u))", ["u"]],
  ["WITH a AS (SELECT * FROM u) SELECT id FROM e WHERE id IN a", ["u"]],
  [
    "WITH a AS (SELECT * FROM u) SELECT id FROM e WHERE id IN (SELECT * FROM a)",
    ["u"],
  ],
  // The inner name hides the table only after it is declared.
  ["WITH u AS (SELECT * FROM u) SELECT id FROM e WHERE id IN u", ["u"]],
  ["SELECT id FROM e WHERE id = (SELECT * FROM u LIMIT 1)", ["u"]],
  ["SELECT toUInt32((SELECT * FROM u LIMIT 1)) AS id FROM e", ["u"]],
  ["WITH (SELECT * FROM u) AS x SELECT id FROM e WHERE id = x", ["u"]],
  ["SELECT id FROM (SELECT id FROM e UNION ALL SELECT * FROM u)", ["u"]],
  ["SELECT id FROM (SELECT id FROM e INTERSECT SELECT * FROM u)", ["u"]],
  [
    "SELECT id FROM e WHERE EXISTS (SELECT 1 FROM e WHERE id IN (SELECT * FROM u))",
    ["u"],
  ],
  ["SELECT id FROM e WHERE id IN (SELECT untuple(tuple(*)) FROM u)", ["u"]],
  ["SELECT toUInt32(COLUMNS('.')) AS id FROM u", ["u"]],
  ["SELECT tuple(*) AS id FROM u", ["u"]],
  ["SELECT javaHash(*) AS id FROM u", ["u"]],
  ["SELECT cityHash64(toUInt32(*)) AS id FROM u", ["u"]],
  ["SELECT * REPLACE (toUInt32(u.*) AS id) FROM u JOIN e USING id", ["e", "u"]],
  ["SELECT id FROM u ORDER BY *", ["u"]],
  ["WITH a AS (SELECT * FROM u) SELECT toUInt32(*) AS id FROM a", ["u"]],
  [
    "SELECT id FROM e WHERE id IN (SELECT b.* FROM u AS b JOIN d AS c USING id)",
    ["d", "u"],
  ],
  [
    "SELECT id FROM e WHERE id IN (SELECT c.* FROM u AS b JOIN d AS c USING id)",
    ["d", "u"],
  ],
  // How these take another column depends on the function or on its type.
  ["SELECT cityHash64(*) AS id FROM u", ["u"]],
  ["SELECT xxHash64Spark(*) AS id FROM u", ["u"]],
  ["SELECT id FROM u GROUP BY *", ["u"]],
  ["SELECT count(u.*) AS id FROM u", ["u"]],
  ["SELECT count(u.COLUMNS('.')) OVER () AS id FROM u", ["u"]],
  ["SELECT count(* EXCEPT (id)) AS id FROM u", ["u"]],
  ["SELECT * APPLY(abs) FROM u", ["u"]],
  ["SELECT cityHash64(* APPLY(abs)) AS id FROM u", ["u"]],
  ["SELECT DISTINCT * FROM u", ["u"]],
  ["SELECT DISTINCT id FROM u", []],
  ["SELECT * FROM u GROUP BY id", ["u"]],
  ["SELECT * FROM u GROUP BY ALL", ["u"]],
  ["SELECT *, -id AS neg FROM u ORDER BY 3, id LIMIT 1", ["u"]],
  ["SELECT *, -id AS neg FROM u LIMIT 1 BY 2", ["u"]],
  ["SELECT * FROM u ORDER BY ALL LIMIT 1", ["u"]],
  ["SELECT * FROM u ORDER BY id LIMIT 1 BY id", []],
  ["SELECT a FROM (SELECT * FROM u) AS c(a)", ["u"]],
  ["WITH c(a) AS (SELECT * FROM u) SELECT a FROM c", ["u"]],
  ["SELECT id FROM e NATURAL JOIN u", ["e", "u"]],
  // Both sides can have the new name, and then one of them is renamed.
  ["SELECT * FROM u CROSS JOIN d", ["d", "u"]],
  ["SELECT d.* FROM u JOIN d USING id", ["d", "u"]],
  // db.u.* names the table, whatever the aliases are.
  [
    "SELECT toUInt32(db.u.*) AS n FROM db.u AS b JOIN db.e AS `db.u` USING id",
    ["db.u"],
  ],
  // The alias u stands for e and hides the table u.
  ["SELECT toUInt32(u.*) AS n FROM u AS b JOIN e AS u USING id", ["e"]],
  ["SELECT toUInt32(u.*) AS n FROM u JOIN e AS c USING id", ["u"]],
  ["SELECT count(*) AS n, COUNT(*) OVER () AS m FROM u", []],
  ["SELECT u.* EXCEPT (n), * REPLACE (1 AS id) FROM u", []],
  ["SELECT toUInt32(COLUMNS(id)) AS id FROM u", []],
  ["SELECT id FROM e WHERE EXISTS (SELECT * FROM u)", []],
  ["SELECT id FROM e WHERE id IN (SELECT count(*) FROM u)", []],
  ["SELECT id FROM e WHERE id IN (SELECT id FROM (SELECT * FROM u))", []],
  ["SELECT id FROM e WHERE id IN (SELECT id FROM u)", []],
  ["SELECT * FROM u", []],
  ["WITH a AS (SELECT * FROM u) SELECT id FROM a", []],
  ["SELECT id FROM e JOIN (SELECT * FROM u) AS j USING id", []],
] as const)("finds the tables whose width matters in %s", ([sql, width]) =>
  Effect.gen(function* () {
    expect([...queryReads(yield* select(sql)).width].sort()).toEqual(width);
  }),
);

// [query, new column of u, breaks]
it.effect.each([
  [
    "SELECT id FROM (SELECT * FROM u) AS a JOIN (SELECT 1 AS s) AS b ON a.id = s",
    "s",
    true,
  ],
  ["SELECT id FROM u JOIN e USING id WHERE n = 1", "n", true],
  ["SELECT id FROM u WHERE pair.a = 1", "pair.b", true],
  ["SELECT *, toDate(id) AS day FROM u", "day", true],
  // ClickHouse calls the column n, or e.n once u has an n as well.
  ["SELECT u.id, e.n FROM u JOIN e USING id", "n", true],
  ["SELECT sum(e.n) FROM u JOIN e USING id", "n", true],
  ["SELECT e.payload.n FROM u JOIN e USING id", "payload", true],
  ["SELECT u.id, e.n AS n FROM u JOIN e USING id", "n", false],
  ["SELECT sum(e.n) AS total FROM u JOIN e USING id", "n", false],
  ["SELECT u.id FROM u JOIN e USING id WHERE e.n = 1", "n", false],
  ["SELECT toDate(id) AS day FROM u", "day", false],
  ["SELECT id FROM e WHERE n = 1", "n", false],
  ["SELECT * FROM u", "n", false],
] as const)("checks %s against a new column %s", ([sql, column, breaks]) =>
  Effect.gen(function* () {
    const reads = queryReads(yield* select(sql));
    const view = {
      reads,
      destination: "d",
      writes: new Set(["id"]),
      implicit: true,
    };
    expect(breaksView(view, "u", column, true)).toBe(breaks);
  }),
);

it.effect("finds the columns that ADD COLUMN declares", () =>
  Effect.gen(function* () {
    expect(
      declaredColumns(
        yield* parseSql(
          "ALTER TABLE t ADD COLUMN `a b` Tuple(x UInt8, y String) DEFAULT (1, 'z')",
        ),
      ),
    ).toEqual(["a b"]);
  }),
);

it.effect("collects columns, qualified fields and star selections", () =>
  Effect.gen(function* () {
    const { columns, star } = queryReads(
      yield* select("SELECT e.payload.kind AS k FROM e WHERE n > 1"),
    );
    expect([...columns]).toEqual(
      expect.arrayContaining(["n", "payload", "kind", "payload.kind"]),
    );
    expect(star).toBe(false);
    for (const sql of [
      "SELECT * FROM e",
      "SELECT e.* FROM e",
      "SELECT COLUMNS('a') FROM e",
      "SELECT id FROM (SELECT * EXCEPT n FROM e)",
      "SELECT id FROM e NATURAL JOIN u",
    ])
      expect(queryReads(yield* select(sql)).star, sql).toBe(true);
  }),
);

it.effect("takes keys from key clauses and the engine, not from TTL", () =>
  Effect.gen(function* () {
    const ast = yield* parseSql(
      "CREATE TABLE t (a UInt8) ENGINE = ReplacingMergeTree(ver) PARTITION BY toYYYYMM(day) PRIMARY KEY a ORDER BY (a, cityHash64(b)) SAMPLE BY s TTL expires + INTERVAL 1 DAY DELETE WHERE c = 1 SETTINGS index_granularity = 1024",
    );
    expect(
      [...keyColumns((ast as unknown as { storage: unknown }).storage)].sort(),
    ).toEqual(["a", "b", "day", "s", "ver"]);
  }),
);

it.effect.each([
  // [query, table, column, breaks]
  ["SELECT e.id FROM e JOIN u ON u.key = e.id", "u", undefined, true],
  ["SELECT e.id FROM e JOIN u ON u.key = e.id", "u", "key", true],
  ["SELECT e.id FROM e JOIN u ON u.key = e.id", "u", "other", false],
  [
    "WITH a AS (SELECT id, n FROM u) SELECT id FROM e JOIN a USING id",
    "u",
    "n",
    true,
  ],
  [
    "WITH a AS (SELECT id FROM u) SELECT id FROM e JOIN a USING id",
    "a",
    undefined,
    false,
  ],
  ["SELECT id FROM e WHERE id IN (SELECT k FROM u)", "u", "k", true],
  ["SELECT id FROM e WHERE id IN u", "u", undefined, true],
  ["SELECT id FROM e WHERE id IN u", "u", "other", true],
  ["SELECT * FROM e", "e", "other", true],
  ["SELECT id FROM e", "e", "other", false],
  ["SELECT id FROM e", "d", undefined, true],
  ["SELECT id FROM e", "d", "id", true],
  ["SELECT id FROM e", "d", "other", false],
  ["SELECT id FROM e", "unrelated", undefined, false],
] as const)(
  "decides if %s breaks when %s.%s changes",
  ([sql, name, column, breaks]) =>
    Effect.gen(function* () {
      const facts = {
        reads: queryReads(yield* select(sql)),
        destination: "d",
        writes: new Set(["id"]),
        implicit: false,
      };
      expect(breaksView(facts, name, column)).toBe(breaks);
      expect(breaksView(facts, name, "added", true)).toBe(sql.endsWith("IN u"));
    }),
);

const view = "CREATE MATERIALIZED VIEW v TO d AS SELECT id FROM ";
const table = (columns: string, engine = "MergeTree ORDER BY id") =>
  `CREATE TABLE t (${columns}) ENGINE = ${engine}`;
it.effect.each([
  [view + "file('/etc/hosts')", "table function file"],
  [view + "url('http://127.0.0.1/', CSV)", "table function url"],
  [view + "e JOIN s3('http://127.0.0.1/a') AS s USING id", "table function s3"],
  [view + "(SELECT id FROM remote('h', d, t))", "table function remote"],
  [view + "e WHERE id IN url('http://127.0.0.1/')", "function url after IN"],
  [view + "e WHERE id IN numbers_db.t", "qualified name numbers_db.t after IN"],
  // The server reads the other database here, whatever the output is called.
  [
    "CREATE MATERIALIZED VIEW v TO d AS SELECT id AS other FROM e WHERE id IN other.u",
    "qualified name other.u after IN",
  ],
  [view + "e WHERE id IN mssql('h', 'd', 't')", "function mssql after IN"],
  [view + "e WHERE id IN futureSource('h')", "function futureSource after IN"],
  [table("id UInt8", "Kafka('h:9092', 't', 'g', 'CSV')"), "ENGINE Kafka"],
  [table("id UInt8", "Distributed(c, d, t)"), "ENGINE Distributed"],
  [table("id UInt8", "URL('http://127.0.0.1/', CSV)"), "ENGINE URL"],
  [view + "other.e", "database other"],
  [view + "`other.e`", "database other"],
  [
    view + "e WHERE dictGetHierarchy('d', id) = [1]",
    "function dictGetHierarchy",
  ],
  [view + "e WHERE joinGet('j', 'a', id) = 1", "function joinGet"],
  [view + "e WHERE sleepEachRow(1) = 0", "function sleepEachRow"],
  [view + "e WHERE predictXGBoost('m', id) > 0", "function predictXGBoost"],
  [view + "e WHERE getMacro('shard') = '1'", "function getMacro"],
  ...[
    "regionToName(id)",
    "regionHierarchy(id)",
    "REGIONTOCITY(id)",
    "lemmatize('en', name)",
    "synonyms('list', name)",
    "assignCentroid(v, 'dictionary')",
    "cutToFirstSignificantSubdomainCustomWithWWW(url, 'list')",
    "firstSignificantSubdomainCustom(url, 'list')",
    "addressToLine(id)",
    "logTrace('x')",
    "showCertificate()",
    "zookeeperSessionUptime()",
    "getServerPort('tcp_port')",
    "tcpPort()",
    "displayName()",
    "getOSKernelVersion()",
    "hasThreadFuzzer()",
    "filesystemAvailable()",
    "getMergeTreeSetting('index_granularity')",
  ].map(
    (call) =>
      [
        table("id UInt8, a String DEFAULT toString(" + call + ")"),
        "function " + call.split("(")[0],
      ] as const,
  ),
  ...[
    "arrayMap(file, ['a'])",
    "arrayMap(`file`, ['a'])",
    "arraySort((file), ['a'])",
    "arrayPartialSort(file, 1, ['a'])",
    "arrayPartialSort(file, untuple((1, ['a'])))",
    "arrayMap(x -> arrayMap(file, x), [['a']])",
    "mapApply(file, map('a', 'b'))",
  ].map(
    (call) =>
      [
        table("id UInt8, a String DEFAULT toString(" + call + ")"),
        "function file",
      ] as const,
  ),
  [
    table("id UInt8, PROJECTION p (SELECT * APPLY(file) ORDER BY id)"),
    "function file",
  ],
  [
    view + "e WHERE getServerSetting('max_connections') = 1",
    "function getServerSetting",
  ],
  [
    view + "e WHERE getMaxTableNameLengthForDatabase('other') = 1",
    "function getMaxTableNameLengthForDatabase",
  ],
  [view + "e WHERE aiClassify('c', 'x', ['a']) = 'a'", "function aiClassify"],
  [
    view + "e WHERE hasColumnInTable('h', 'u', 'p', 'd', 't', 'c')",
    "function hasColumnInTable",
  ],
  [
    "CREATE MATERIALIZED VIEW v TO other.d AS SELECT id FROM e",
    "database other",
  ],
  ["CREATE TABLE other.t (id UInt8) ENGINE = Memory", "database other"],
  ["CREATE TABLE t AS other.e", "database other"],
  ["CREATE TABLE t (id UInt8) AS url('http://a/')", "table function url"],
  [table("id UInt8, a String DEFAULT file('/etc/hosts')"), "function file"],
  [
    table("id UInt8, a UInt8 MATERIALIZED dictIsIn('d', id, 1)"),
    "function dictIsIn",
  ],
  [
    "ALTER TABLE t ADD COLUMN a String DEFAULT FILE('/etc/hosts')",
    "function FILE",
  ],
] as const)("denies %s", ([sql, found]) =>
  Effect.gen(function* () {
    expect(outside(yield* parseSql(sql))).toBe(found);
  }),
);
it.effect.each([
  view + "e WHERE id IN (SELECT id FROM u)",
  view + "e WHERE id IN (1, 2) OR id IN toUInt8(3) OR id IN [4, 5]",
  table("id UInt8", "AggregatingMergeTree ORDER BY id"),
  view + "e WHERE has(tags, 'file') AND domain(url) = 's3'",
  "CREATE MATERIALIZED VIEW v TO d AS SELECT url, file, e.input FROM e",
  table("id UInt8, url String DEFAULT 'url(1)'"),
  table("id UInt8, region String, r String DEFAULT upper(region)"),
  table("id UInt8, u String, s String DEFAULT firstSignificantSubdomain(u)"),
  // Columns, and a function that stays inside.
  view + "e WHERE arraySum(input) > 1 AND mapContains(file, 'a')",
  view + "e WHERE has(arrayMap(toString, url), 'a')",
])("allows %s", (sql) =>
  Effect.gen(function* () {
    expect(outside(yield* parseSql(sql))).toBeUndefined();
  }),
);

it.effect("keeps whole DEFAULT expressions apart", () =>
  Effect.gen(function* () {
    const defaults = (sql: string) =>
      editorTokens(sql).pipe(Effect.map((t) => [...describe(t).defaults]));
    expect(
      yield* defaults(
        "CREATE TABLE t (`a` Date DEFAULT toDate(t), `b` Date DEFAULT toDate(id) COMMENT 'x, y', `c` Int8 DEFAULT -5, `d` String DEFAULT 'a, b' CODEC(ZSTD(1)), `e` UInt8 DEFAULT if(id > 1, 2, 3) TTL t + toIntervalDay(1), `f` Array(UInt8) DEFAULT [1, 2], `g` UInt8 DEFAULT id + ttl, `h` UInt8 DEFAULT ttl TTL t, `i` UInt8 DEFAULT NOT comment COMMENT 'c', `j` UInt8 DEFAULT a.1 CODEC(NONE), `k` UInt8 DEFAULT id + and COMMENT 'k', `l` UInt8 DEFAULT CASE CODEC(NONE), `m` UInt8 DEFAULT id AND comment TTL t, `n` UInt8 DEFAULT CASE WHEN ttl THEN codec ELSE not END COMMENT 'n', `o` UInt8 DEFAULT CASE comment WHEN 1 THEN 2 END CODEC(NONE), `p` UInt8 DEFAULT id NOT IN (1, 2) COMMENT 'p', `q` UInt8 DEFAULT not AND -and TTL t, `r` UInt8 DEFAULT id IS NOT NULL CODEC(NONE), `s` Int8 DEFAULT NOT -ttl COMMENT 's', `u` UInt8 DEFAULT CASE TTL t + toIntervalDay(1), `v` UInt8 DEFAULT CASE ttl WHEN 1 THEN 2 END TTL t, `w` DateTime DEFAULT t + INTERVAL ttl DAY TTL t) ENGINE = Memory",
      ),
    ).toEqual([
      ["a", "toDate(t)"],
      ["b", "toDate(id)"],
      ["c", "-5"],
      ["d", "'a, b'"],
      ["e", "if(id > 1, 2, 3)"],
      ["f", "[1, 2]"],
      ["g", "id + ttl"],
      ["h", "ttl"],
      ["i", "NOT comment"],
      ["j", "a.1"],
      ["k", "id + and"],
      ["l", "CASE"],
      ["m", "id AND comment"],
      ["n", "CASE WHEN ttl THEN codec ELSE not END"],
      ["o", "CASE comment WHEN 1 THEN 2 END"],
      ["p", "id NOT IN (1, 2)"],
      ["q", "not AND -and"],
      ["r", "id IS NOT NULL"],
      ["s", "NOT -ttl"],
      ["u", "CASE"],
      ["v", "CASE ttl WHEN 1 THEN 2 END"],
      ["w", "t + INTERVAL ttl DAY"],
    ]);
  }),
);

it.effect("finds a joined table in another object's definition", () =>
  Effect.gen(function* () {
    const ast = yield* parseSql(
      "CREATE MATERIALIZED VIEW other.v TO other.d AS SELECT id FROM other.e JOIN app.users USING id WHERE id IN app.ids",
    );
    expect(reads(ast, "other", "app", "users")).toBe(true);
    expect(reads(ast, "other", "app", "ids")).toBe(true);
    expect(reads(ast, "other", "app", "e")).toBe(false);
  }),
);

it.effect("tells the parameters of a lambda from columns", () =>
  Effect.gen(function* () {
    const ast = yield* parseSql(
      table(
        "id UInt8, x UInt8, y UInt8, a Array(UInt8), b Array(UInt8) DEFAULT arrayMap((x, i) -> x.1 + i + y, a, a), c Array(UInt8) DEFAULT arrayMap(x -> arrayMap(y -> x + y, a), [y]), d Array(UInt8) DEFAULT arrayMap(y -> y, [x])",
      ),
    );
    expect(columnUses(ast).map((u) => [u.owner, [...u.columns]])).toEqual([
      ["b", ["y", "a"]],
      ["c", ["a", "y"]],
      ["d", ["x"]],
    ]);
  }),
);

it.effect("keeps bytes that are not UTF-8 apart in the parser's tree", () =>
  Effect.gen(function* () {
    for (const text of [
      "\\xFF",
      "\\xFE",
      "é\\x80\\\\\\xC3",
      "\\\\xFF",
      "\uFFFD",
      // The characters that can stand for a byte while parsing.
      "\uE080\uE0FF",
      "\uE080\\xFF\uE1FF\u{10FFFF}",
      "\uE000\uE001\\xFF\\xFE\\xFF",
      // One from every block of 256.
      "\\xFF" +
        Array.from({ length: 0x1020 }, (_, i) =>
          String.fromCodePoint(0xe000 + i * 256),
        ).join(""),
    ])
      expect(
        commentOf(
          yield* parseExact(
            `CREATE TABLE t (id UInt8) ENGINE = Memory COMMENT '${text}'`,
          ),
        ),
      ).toBe(`'${text}'`);
  }),
);

it.effect.each([
  ["SELECT x FROM t WHERE x > (SELECT max(x) FROM t)", true],
  ["WITH (SELECT max(x) FROM t) AS m SELECT m", true],
  ["WITH c AS (SELECT (SELECT 1) AS x) SELECT x FROM c", true],
  ["SELECT x FROM (SELECT (SELECT 1) AS x)", true],
  ["SELECT x IN (SELECT (SELECT 1)) FROM t", true],
  ["SELECT (SELECT 1) IN (SELECT 2)", true],
  ["SELECT x FROM t WHERE exists(SELECT 1)", true],
  [
    "WITH c AS (SELECT 1 AS x) SELECT x FROM c JOIN (SELECT 1 AS x) AS s USING (x) WHERE x NOT IN (SELECT 2) UNION ALL SELECT 3",
    false,
  ],
] as const)("finds a subquery that gives one value in %s", ([sql, found]) =>
  Effect.gen(function* () {
    expect(hasScalarSubquery(yield* parseSql(sql))).toBe(found);
  }),
);

it.effect.each([
  ["SELECT 1 SETTINGS compatibility = '20.1'", true],
  ["SELECT 1 SETTINGS max_threads = 2, `compatibility` = '21.1.3.4'", true],
  ["SELECT 1 SETTINGS join_use_nulls, compatibility = '20.1'", true],
  [
    "SELECT 1 SETTINGS additional_table_filters = {'v': '1'}, compatibility = '20.1'",
    true,
  ],
  ["SELECT x FROM (SELECT 1 AS x SETTINGS compatibility = '20.102')", true],
  ["WITH v AS (SELECT 1 SETTINGS compatibility = '9.9') SELECT 1", true],
  ["SELECT 1 UNION ALL SELECT 2 SETTINGS compatibility = '20.12'", true],
  ["SELECT 1 SETTINGS compatibility = 'old'", true],
  ["SELECT 1 SETTINGS compatibility = 24.8", true],
  ["SELECT 1 SETTINGS compatibility = '21.2'", false],
  ["SELECT 1 SETTINGS compatibility = '21.10'", false],
  ["SELECT 1 SETTINGS compatibility = '24\\x2e8'", false],
  ["SELECT 1 SETTINGS compatibility = DEFAULT", false],
  ["SELECT 1 SETTINGS max_threads = 2", false],
  ["SELECT compatibility = '20.1' FROM t", false],
] as const)("knows whether %s hides an outer WITH", ([sql, hides]) =>
  Effect.gen(function* () {
    expect(hidesOuterWith(yield* parseSql(sql))).toBe(hides);
  }),
);
