import { it } from "@effect/vitest";
import { AnalysisEngine } from "@clickbox/core";
import { Effect } from "effect";
import { analyze } from "../src/index.ts";
import { beforeAll, expect, test } from "vitest";
import { Parser } from "@clickbox/core/wasm";
import { inspectQuery } from "../src/query.ts";

beforeAll(() => Parser.init());
function inspect(sql: string) {
  const result = Parser.parse(sql);
  if (result.error) throw Error(result.error.message);
  return inspectQuery(sql, result.ast);
}

test("collect native parameters once and ignore comments and quoted identifiers", () => {
  const { params, text } = inspect(
    "SELECT id AS `{fake:String}` FROM events -- {ignored:String}\n WHERE id={id:UInt64} AND workspace_id={id:UInt64}; -- end",
  );
  expect(params).toEqual({ id: "UInt64" });
  expect(text).not.toContain(";");
  expect(text).toContain("-- end");
});

test.each([
  "SELECT id FROM events WHERE id={id:UInt64} AND workspace_id={id:String}",
  "SELECT id FROM events WHERE id={id:UInt128}",
  "SELECT * FROM url('https://example.com')",
  "SELECT * FROM events SETTINGS max_threads=1",
  "SELECT * FROM events FORMAT JSON",
  "SELECT * FROM events INTO OUTFILE 'x'",
  "SELECT * FROM events; SELECT 2",
  "SELECT * FROM {table:Identifier}",
  "SELECT sleep(1) FROM events",
  "SELECT file('x')",
  "SELECT hasColumnInTable('host','db','t','x')",
  "SELECT id FROM events WHERE id IN {t:Identifier}",
  "SELECT id FROM events WHERE id GLOBAL NOT IN {t:Identifier}",
  "SELECT 1 UNION ALL SELECT * FROM url('http://example.com')",
  "SELECT * FROM events WHERE id IN (SELECT id FROM file('x'))",
  "SELECT count(sleep(id)) AS total FROM events",
  "DELETE FROM events WHERE id=1",
])("reject unsupported SQL before analysis: %s", (sql) => {
  expect(() => inspect(sql)).toThrow();
});

it.effect.each([
  { fields: [] },
  { fields: [{ name: "id", type: "AggregateFunction(sum, UInt64)" }] },
  {
    fields: [
      { name: "id", type: "UInt64" },
      { name: "id", type: "String" },
    ],
  },
  { fields: [{ name: "id", type: null }] },
])("rejects invalid DESCRIBE metadata $fields", ({ fields }) =>
  Effect.gen(function* () {
    const result = yield* analyze("SELECT id FROM events").pipe(
      Effect.provideService(AnalysisEngine, {
        rows: () => Effect.succeed(fields),
      }),
      Effect.flip,
    );
    expect(result._tag).toBe("SchemaError");
  }),
);
test("preserves UTF-8 and literal semicolons, removing only the terminator", () => {
  const sql = "SELECT {p:String} AS label FROM events /* 🪿 ; */; -- ;";
  expect(inspect(sql)).toMatchObject({
    text: sql.replace("*/;", "*/"),
    params: { p: "String" },
  });
});

test("collects parameters across scoped SELECTs and rejects unsafe nested clauses", () => {
  expect(
    inspect(
      "WITH x AS (SELECT id FROM events WHERE id={id:UInt64}) SELECT x.id, lower(e.name) AS label FROM x LEFT JOIN events e ON x.id=e.id WHERE e.name={name:String}",
    ).params,
  ).toEqual({ id: "UInt64", name: "String" });
  for (const sql of [
    "WITH x AS (SELECT sleep(id) FROM events) SELECT * FROM x",
    "WITH x AS (SELECT id FROM events WHERE id={id:UInt64}) SELECT id FROM x WHERE id={id:String}",
    "SELECT * FROM events JOIN url('https://example.com') AS y ON events.id=y.id",
    "SELECT * FROM (SELECT * FROM events SETTINGS max_threads=2) AS t",
    "SELECT sum(sleep(id)) AS total FROM events",
  ])
    expect(() => inspect(sql), sql).toThrow();
});

test.each([
  "SELECT * FROM (SELECT * FROM events)",
  "SELECT * FROM events UNION ALL SELECT * FROM events",
  "SELECT * FROM events CROSS JOIN boundaries",
  "SELECT count() OVER () AS total FROM events",
  "SELECT count() AS total FROM events GROUP BY name WITH TOTALS",
  "SELECT count() AS total FROM events GROUP BY name WITH ROLLUP",
  "SELECT count() AS total FROM events HAVING total > 1",
  "SELECT COUNT(*) AS total FROM events",
  "SELECT name, workspace_id, count() AS total FROM events GROUP BY name, workspace_id ORDER BY total DESC, name ASC",
  "SELECT count(id) AS total FROM events",
  "SELECT toUInt64(count()) AS total FROM events",
  "SELECT name FROM events GROUP BY name ORDER BY count() DESC",
])("preserves aggregate SQL: %s", (sql) => {
  expect(inspect(sql)).toEqual({ kind: "query", text: sql, params: {} });
});

test.each([
  "count()",
  "COUNT(*)",
  "avg(id)",
  "sum(id)",
  "min(id)",
  "max(id)",
  "uniqExact(name)",
])("lets the engine name %s", (aggregate) => {
  const sql = "SELECT " + aggregate + " FROM events";
  expect(inspect(sql).text).toBe(sql);
});

test("finds bindings even inside functions and parametric aggregates", () => {
  expect(
    inspect(
      "SELECT lower({p:String}) AS label,windowFunnel({window:UInt32})(id,id=1) AS step FROM events",
    ).params,
  ).toEqual({ p: "String", window: "UInt32" });
});

it.effect(
  "only describes the INSERT target and rejects generated columns",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const check = (sql: string) =>
        analyze(sql).pipe(
          Effect.provideService(AnalysisEngine, {
            rows: (query) => {
              calls.push(query);
              return Effect.succeed(
                ["", "DEFAULT", "ALIAS", "MATERIALIZED"].map(
                  (default_type, i) => ({
                    name: "c" + i,
                    default_type,
                    type: "UInt64",
                  }),
                ),
              );
            },
          }),
        );
      const result = yield* check(
        "-- {fake:String}\ninsert into t (c1,c0) SELECT {id:UInt64},{id:UInt64};",
      );
      expect(result.params).toEqual({ id: "UInt64" });
      for (const column of ["c2", "c3"]) {
        const failure = yield* Effect.flip(
          check("INSERT INTO t (" + column + ") SELECT {id:UInt64}"),
        );
        expect(failure._tag).toBe("InvalidQuery");
      }
      const bulk = yield* check(
        "INSERT INTO t (c1,c0) FORMAT RowBinaryWithNamesAndTypes",
      );
      expect(bulk.kind).toBe("insert");
      expect(Object.entries(bulk.row)).toEqual([
        ["c1", "UInt64"],
        ["c0", "UInt64"],
      ]);
      for (const column of ["c2", "c3", "missing"]) {
        const error = yield* Effect.flip(
          check(
            "INSERT INTO t (" + column + ") FORMAT RowBinaryWithNamesAndTypes",
          ),
        );
        expect(error._tag).toBe("InvalidQuery");
      }
      expect(calls).toEqual(Array(7).fill("DESCRIBE TABLE `t`"));
    }),
);

test.each([
  "events FORMAT RowBinaryWithNamesAndTypes",
  "events (id) FORMAT JSONEachRow",
  "events (id,id) FORMAT RowBinaryWithNamesAndTypes",
  "events (id) FORMAT RowBinaryWithNamesAndTypes\n123",
  "events (id) FORMAT RowBinaryWithNamesAndTypes; DROP TABLE events",
  "events SELECT {id:UInt64}",
  "db.events (id) SELECT {id:UInt64}",
  "events (id,id) SELECT {a:UInt64},{b:UInt64}",
  "events (id,name) SELECT {id:UInt64}",
  "events (id) SELECT {id:UInt64},{b:String}",
  "events (id,name) SELECT {id:UInt64},{id:String}",
  "events (id) SELECT 42",
  "events (id) SELECT {id:UInt64} FROM events",
  "events (id) SELECT {id:UInt64} WHERE 0",
  "events (id) SELECT {id:UInt64} UNION ALL SELECT {id:UInt64}",
  "events (id) SELECT {id:UInt64} AS x",
  "events (id) SELECT toUInt64({id:UInt64})",
  "events (id) SETTINGS async_insert=1 SELECT {id:UInt64}",
  "events (id) SELECT {id:UInt64} SETTINGS max_threads=1",
  "events (id) VALUES ({id:UInt64})",
  "events (id) SELECT {id:UInt128}",
  "events (id) SELECT {id:Enum('a')}",
  "events (id) SELECT {id:Array(Nullable(Enum8('a' = 1)))}",
  "events (id) SELECT ({id:UInt64},{id:UInt64})",
  "events (id) SELECT {id:UInt64}; DELETE FROM events",
  "events (id) SELECT id FROM events",
  "events (id) FORMAT JSONEachRow",
])("rejects unsupported INSERT INTO %s", (tail) => {
  expect(() => inspect("INSERT INTO " + tail)).toThrow();
});

test("compares parameter declarations structurally and compiles only real parameter tokens", () => {
  expect(
    inspect("SELECT {v:Decimal64(2)} AS a, {v:Decimal(18, 2)} AS b FROM events")
      .params,
  ).toEqual({ v: "Decimal(18, 2)" });
  expect(() =>
    inspect("SELECT {v:Decimal64(2)} AS a, {v:Decimal64(3)} AS b FROM events"),
  ).toThrow("Conflicting parameter");
  const sql =
    "SELECT /* 🌿 {v:Array(Decimal(18,2))} */ {v:Array(Decimal(18,2))} AS a, {v:Array(Decimal64(2))} AS b FROM events";
  const cast = "CAST({v:Array(String)} AS Array(Decimal(18, 2)))";
  expect(inspect(sql).text).toBe(
    "SELECT /* 🌿 {v:Array(Decimal(18,2))} */ " +
      cast +
      " AS a, " +
      cast +
      " AS b FROM events",
  );
  expect(
    inspect("SELECT {v:DateTime('Europe/London')} AS stamp FROM events").text,
  ).toContain("CAST({v:DateTime('UTC')} AS DateTime('Europe/London'))");
});

test("sends an Enum parameter as its name, because Enums compare by number", () => {
  const result = inspect(
    "SELECT id FROM events WHERE name = {a:Enum('x', 'it\\'s')} OR name IN {b:Array(Enum8('x'=1))} OR name = {c:Nullable(Enum('}'))}",
  );
  expect(result.params).toEqual({
    a: "Enum('x', 'it\\'s')",
    b: "Array(Enum8('x'=1))",
    c: "Nullable(Enum('}'))",
  });
  expect(result.text).toBe(
    "SELECT id FROM events WHERE name = CAST({a:Enum('x', 'it\\'s')} AS String) OR name IN CAST({b:Array(Enum8('x' = 1))} AS Array(String)) OR name = CAST({c:Nullable(Enum('}'))} AS Nullable(String))",
  );
  expect(() =>
    inspect(
      "SELECT id FROM events WHERE name = {a:Enum('x')} OR name = {a:Enum('y')}",
    ),
  ).toThrow("Conflicting parameter");
});

// `P` is the parameter and `L` an array of them.
const enums = (sql: string) =>
  inspect(
    sql
      .replace(/\bP\b/g, "{p:Enum('b', 'a')}")
      .replace(/\bL\b/g, "{l:Array(Enum('b', 'a'))}"),
  );

test.each([
  "SELECT P AS p, L AS l FROM events",
  "SELECT id, P AS p FROM events UNION ALL SELECT id, P AS p FROM events",
  "SELECT id FROM events WHERE name = P AND P != name AND name <=> P AND names = L",
  "SELECT id FROM events WHERE name IN P AND name IN (P, 'c', NULL) AND name NOT IN L AND name IN [P]",
  "SELECT id FROM events WHERE P IN ('a', 'b', NULL) AND P NOT IN 'a' AND P IN ['a'] AND P IN L",
  "SELECT id FROM events WHERE name IN (P, {other:String}) AND P IN {names:Array(String)}",
  "SELECT id AS length, id AS cast FROM events WHERE length(L) > 0 AND name = P",
  "WITH a -> a + 1 AS next SELECT next(id) AS n FROM events WHERE name = P",
  "SELECT id, has(L, 'a') AS a, has(L, P) AS b FROM events",
  "SELECT id FROM events WHERE has(names, P) AND hasAny(names, L) AND hasAll(names, [P, 'c'])",
  "SELECT id FROM events WHERE empty(L) OR notEmpty(L) OR length(L) > 1 OR P IS NULL OR P IS NOT NULL",
  "SELECT CASE P WHEN 'a' THEN id WHEN 'b' THEN 2 ELSE 0 END AS x FROM events",
  "SELECT id FROM events WHERE toString(P) < 'b' OR CAST(L AS Array(String)) < ['b'] OR P::LowCardinality(String) < 'b'",
  "WITH P AS sort SELECT id, sort FROM events ORDER BY if(sort = 'a', id, 0), sort",
  "WITH P AS sort SELECT id, row_number() OVER (ORDER BY if(sort = 'a', id, 0)) AS n FROM events",
  "WITH recent AS (SELECT id FROM events WHERE name = P) SELECT id FROM recent",
  "SELECT a.id FROM events AS a JOIN events AS b ON a.id = b.id AND b.name = P",
  // The same name in another scope is something else.
  "SELECT P AS x, arrayMap(x -> x + 1, [1, 2]) AS a FROM events",
  "SELECT P AS x FROM (SELECT id + 1 AS x FROM events WHERE x < 5)",
  "SELECT P AS x FROM events UNION ALL SELECT max(x) AS y FROM other",
  "SELECT 0 AS n UNION ALL (WITH P AS x SELECT 1 AS n) UNION ALL SELECT x < 2 AS n FROM other",
])("accepts an Enum parameter where only its name matters: %s", (sql) => {
  expect(() => enums(sql)).not.toThrow();
});

test.each([
  "SELECT id FROM events WHERE P = 'c'",
  "SELECT id FROM events WHERE 'c' != P",
  "SELECT id FROM events WHERE P <=> 'c'",
  "SELECT id FROM events WHERE P = 'B'",
  "SELECT id FROM events WHERE P IN 'c'",
  "SELECT id FROM events WHERE P NOT IN ('a', 'c')",
  "SELECT id FROM events WHERE P IN ['a', 'c']",
  "SELECT id FROM events WHERE P IN ('c', {s:String})",
  "SELECT id FROM events WHERE has(L, 'c')",
  "SELECT id FROM events WHERE hasAny(L, ['a', 'c'])",
  "SELECT id FROM events WHERE L = ['c']",
  "SELECT CASE P WHEN 'a' THEN 'x' WHEN 'c' THEN 'y' END AS x FROM events",
  "WITH P AS sort SELECT id FROM events ORDER BY if(sort = 'c', id, 0)",
  "SELECT id FROM events WHERE {p:Nullable(Enum('b', 'a'))} = 'c'",
])("refuses a name that the Enum parameter does not have: %s", (sql) => {
  expect(() => enums(sql)).toThrow(
    /^Enum parameter [pl] has no name "[cB]"\. It has "b", "a"$/,
  );
});

test("allows other names where the parameter is not compared with them", () => {
  for (const sql of [
    "SELECT id FROM events WHERE name = 'c' AND name IN (P, 'c')",
    "SELECT CASE P WHEN 'a' THEN 'c' ELSE 'd' END AS x FROM events",
    "SELECT id FROM events WHERE hasAny(names, [P, 'c'])",
    "SELECT id FROM events WHERE toString(P) = 'c'",
    "WITH P AS s SELECT 1 AS x WHERE s = 'a' AND EXISTS (SELECT 1 FROM other WHERE s = 'c')",
    "WITH P AS v SELECT id FROM events WHERE {c:Identifier} = 'c' AND v = 'a'",
    "WITH P AS v SELECT id, {c:Identifier} AS f FROM events WHERE f = 'c' AND v = 'a'",
    "SELECT id FROM events WHERE arrayExists(x -> x = (P AS status), names) AND status = 'c'",
    "WITH P AS s SELECT id FROM events WHERE s = 'a' OR (WITH name AS s SELECT s = 'c')",
  ])
    expect(() => enums(sql), sql).not.toThrow();
});

test("keeps the row type when WITH names a parameter that the row does not use", () => {
  const from = "WITH {p:String} AS a, lower(a) AS b ";
  for (const sql of [
    "SELECT a FROM events",
    "SELECT tupleElement(t, ifNull((SELECT 2 WHERE b = ''), 1)) AS x FROM events",
    "SELECT id, b AS x FROM events",
    "SELECT id, tupleElement(t, a) AS x FROM events",
    "SELECT x FROM events WHERE (concat(b, 'x') AS x) = ''",
    "SELECT x FROM (SELECT tupleElement(t, a) AS x FROM events)",
    "SELECT id AS x FROM events UNION ALL SELECT b AS x FROM events",
    "SELECT x FROM events ARRAY JOIN splitByChar(',', a) AS x",
    "SELECT * FROM events ARRAY JOIN splitByChar(',', a) AS x",
  ])
    expect(inspect(from + sql), sql).toHaveProperty("dynamic", true);
  for (const sql of [
    "SELECT id FROM events WHERE name = a ORDER BY b",
    "SELECT * FROM events WHERE name = b",
    "SELECT id, 'a' AS x FROM events WHERE name = b",
    "SELECT id FROM (SELECT id FROM events WHERE name = b)",
    "SELECT o.* FROM events AS o LEFT JOIN events AS p ON o.id = p.id AND p.name = b",
    "SELECT o.a AS x FROM events AS o WHERE o.a = a",
    "SELECT q.id FROM (SELECT id FROM events WHERE name = b) AS q",
    "SELECT * FROM (SELECT id FROM events WHERE name = b) AS q",
    "SELECT id FROM events UNION ALL SELECT id FROM events WHERE name = a",
  ])
    expect(inspect(from + sql), sql).not.toHaveProperty("dynamic");
  expect(
    inspect(
      "WITH x -> tupleElement(x, {p:String}) AS f SELECT f(t) AS x FROM events",
    ),
  ).toHaveProperty("dynamic", true);
  expect(
    inspect(
      "WITH {i:UInt8} AS `x.y` SELECT tupleElement(t, `x.y` + 1) AS x FROM events",
    ),
  ).toHaveProperty("dynamic", true);
  expect(
    inspect(
      "WITH CAST(t, {type:String}) AS `x.y` SELECT `x.y`.status AS x FROM events",
    ),
  ).toHaveProperty("dynamic", true);
  const rolling =
    "WITH {n:UInt64} AS width SELECT sum(id) OVER w AS x FROM events WINDOW w AS (ORDER BY id";
  expect(
    inspect(rolling + " ROWS BETWEEN width PRECEDING AND CURRENT ROW)"),
  ).toHaveProperty("dynamic", true);
  expect(inspect(rolling + ") LIMIT width")).not.toHaveProperty("dynamic");
  const cte = "WITH {k:Bool} AS k, c AS (SELECT 2 AS v WHERE k) ";
  expect(inspect(cte + "SELECT c.v FROM c")).not.toHaveProperty("dynamic");
  expect(
    inspect(
      cte +
        "SELECT tupleElement(t, ifNull((SELECT v FROM c), 1)) AS x FROM events",
    ),
  ).toHaveProperty("dynamic", true);
  expect(
    inspect(
      "WITH (SELECT max(id) FROM events WHERE name = {p:String}) AS top SELECT id, top FROM events",
    ),
  ).not.toHaveProperty("dynamic");
});

test.each([
  "SELECT id FROM events WHERE name < P",
  "SELECT id FROM events WHERE name BETWEEN P AND 'c'",
  "SELECT CAST(P AS Int8) AS n FROM events",
  "SELECT P::Int8 AS n FROM events",
  "SELECT toInt8(P) AS n FROM events",
  "SELECT CAST(L AS Array(Int8)) AS n FROM events",
  "SELECT arraySort(L) AS l FROM events",
  "SELECT id FROM events ORDER BY if(id = 1, P, 'a')",
  "SELECT id FROM events ORDER BY coalesce(P, name)",
  "SELECT max(P) AS m FROM events",
  // ClickHouse 26.8 can miss rows for these.
  "SELECT id FROM events WHERE has(L, name)",
  "SELECT id FROM events WHERE has([P, 'c'], name)",
  "SELECT CASE name WHEN P THEN 1 ELSE 0 END AS x FROM events",
  "SELECT CASE id WHEN 1 THEN P ELSE 'c' END AS x FROM events",
  "SELECT CASE id WHEN 1 THEN 'c' ELSE P END AS x FROM events",
  // An Enum matches a number, and its name does not.
  "SELECT id FROM events WHERE P IN (1, 2)",
  "SELECT id FROM events WHERE P IN ('a', 2)",
  "SELECT id FROM events WHERE P IN 1",
  "SELECT id FROM events WHERE P IN (SELECT 1)",
  "SELECT id FROM events WHERE P IN allowed",
  "SELECT CASE P WHEN 1 THEN 1 ELSE 0 END AS x FROM events",
  "SELECT id FROM events WHERE (P, 1) IN ((1, 1))",
  // Text changes the type, and so the order, of the whole array.
  "SELECT name FROM events ORDER BY [name, P]",
  "SELECT row_number() OVER (ORDER BY [name, P]) AS n FROM events",
  "SELECT [name, P] AS pair FROM events ORDER BY pair",
  "SELECT hasAny(names, [name, P]) AS x FROM events",
  "SELECT hasAny(names, ['c', P] AS pair) AS x FROM events ORDER BY arraySort(pair)",
  "SELECT id FROM events WHERE (P, 1) < (name, id)",
  "SELECT id FROM events WHERE has(arrayMap(x -> P, ids), name)",
  "WITH P AS sort SELECT CAST(sort AS Int8) AS n FROM events",
  "WITH P AS a, a AS b SELECT CAST(b AS Int8) AS n FROM events",
  "WITH b AS a, P AS b SELECT CAST(a AS Int8) AS n FROM events",
  "WITH P AS x SELECT arrayMap(y -> x < 'b', [1]) AS a FROM events",
  "WITH P AS x SELECT (SELECT x < 'b') AS a FROM events",
  "SELECT length(P) AS n FROM events",
  "SELECT id FROM events WHERE P IN (1, {n:UInt8})",
  "WITH P AS x SELECT (WITH y -> y + 1 AS x SELECT x < 'b' AND x(1) = 2) AS n",
  "WITH P AS x SELECT empty(x) AS n FROM events",
  "WITH P AS x SELECT 1 AS n WHERE (SELECT x < 'b' WHERE arrayExists(y -> (y = 1 AS x), [1]))",
  "WITH P AS x SELECT 1 AS n WHERE (SELECT x < 'b' FROM numbers(1) AS x)",
  "WITH P AS x SELECT (SELECT 1 FROM events AS x WHERE x < 'b') AS n",
  "WITH P AS x SELECT (SELECT 1 FROM (SELECT 1) AS x WHERE x < 'b') AS n",
  "WITH P AS x SELECT 0 AS n UNION ALL SELECT 1 AS n WHERE x < 'b'",
  "WITH P AS x SELECT 0 AS n INTERSECT SELECT 0 AS n WHERE x < 'b'",
  "(WITH P AS x SELECT 0 AS n) UNION ALL (SELECT 1 AS n UNION ALL SELECT 2 AS n WHERE x < 'b')",
  "WITH P AS x SELECT id FROM events WHERE {name:Identifier} < 'a'",
  "SELECT P AS p, p < 'a' AS x FROM events",
  "SELECT max(p) AS m FROM (SELECT P AS p FROM events)",
  "WITH q AS (SELECT P AS p FROM events) SELECT max(p) AS m FROM q",
  "SELECT (SELECT P) AS x FROM events",
  "SELECT id FROM events WHERE id IN (SELECT P)",
  "SELECT id FROM events ARRAY JOIN L AS l",
  "SELECT P AS p, count() AS n FROM events GROUP BY p WITH ROLLUP",
])("refuses an Enum parameter that could change meaning as text: %s", (sql) => {
  expect(() => enums(sql)).toThrow(/^Enum parameter [pl] is used where /);
});

test.each([
  "WITH (a, b) -> a < b AS equals SELECT P = 'b' AS r",
  "WITH (a, b) -> a < b AS f, f AS equals SELECT P = 'b' AS r",
  "WITH a -> 1 AS toString SELECT toString(P) AS r",
  "WITH (a, b) -> 'b' AS CAST SELECT id FROM events WHERE name = P",
  "WITH a -> a < 'b' AS array SELECT id FROM events WHERE id IN [P]",
  "WITH (a, b) -> a < b AS tuple SELECT id FROM events WHERE id IN (P, 'b')",
])(
  "refuses a lambda that replaces a function Enum parameters need: %s",
  (sql) => {
    expect(() => enums(sql)).toThrow(/^Rename the lambda /);
  },
);

it.effect("refuses writes to an Enum column", () =>
  Effect.gen(function* () {
    for (const type of ["Enum8('a' = 1)", "Array(Enum16('a' = 1))"])
      for (const tail of [
        "SELECT {c:String}",
        "FORMAT RowBinaryWithNamesAndTypes",
      ]) {
        const error = yield* analyze("INSERT INTO t (c) " + tail).pipe(
          Effect.provideService(AnalysisEngine, {
            rows: () => Effect.succeed([{ name: "c", type, default_type: "" }]),
          }),
          Effect.flip,
        );
        expect(error).toMatchObject({
          _tag: "InvalidQuery",
          cause: "Unsupported INSERT type for t.c: " + type,
        });
      }
  }),
);

test("collects parameters in bounded reports", () => {
  expect(
    inspect(`SELECT day, sum(units) AS total FROM usage_events
    WHERE day >= {start:Date} AND day < {end:Date}
    GROUP BY day HAVING total >= {minimum:UInt64}
    ORDER BY day WITH FILL FROM {start:Date} TO {until:Date} STEP 1
    LIMIT {limit:UInt32}`).params,
  ).toEqual({
    start: "Date",
    end: "Date",
    minimum: "UInt64",
    until: "Date",
    limit: "UInt32",
  });
});

test.each([
  "SELECT quantilesExact(sleep(1))(id) AS q FROM events",
  "SELECT dense_rank() OVER (ORDER BY sleep(id)) AS r FROM events",
  "SELECT lagInFrame(id) OVER (PARTITION BY sleep(id) ORDER BY id) AS prev FROM events",
  "SELECT countIf(arrayExists(x -> sleep(x), ids)) AS n FROM events",
  "SELECT name FROM events WHERE sleep(id) = {p:UInt32}",
  "SELECT name FROM events HAVING sleep(id) >= {p:UInt32}",
  "SELECT id FROM events ORDER BY id WITH FILL STEP sleep(1)",
  "SELECT id FROM events LIMIT sleep(1)",
])("rejects unsupported expressions in reports: %s", (sql) => {
  expect(() => inspect(sql)).toThrow();
});

test("never infers a fixed result from a value-dependent projection", () => {
  for (const sql of [
    "SELECT {p:UInt64}",
    "SELECT lower({p:String})",
    "SELECT tupleElement((1,'x'),{idx:UInt8}) AS x",
    "SELECT {col:Identifier} FROM events",
  ])
    expect(inspect(sql)).toMatchObject({ dynamic: true });
  expect(inspect("SELECT {p:String} AS label")).not.toHaveProperty("dynamic");
  const sql = "SELECT abs(CuStOm(id)) FROM events";
  expect(() =>
    inspectQuery(sql, Parser.parse(sql).ast, new Set(["custom"])),
  ).toThrow(/disabled/);
});
