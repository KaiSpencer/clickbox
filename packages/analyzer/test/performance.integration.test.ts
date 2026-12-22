import { expect, it } from "@effect/vitest";
import { AnalysisEngine, Database, restrictAnalysis } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { catalog } from "../src/catalog.ts";
import {
  keyUse,
  performanceNotes,
  performanceQuery,
  probeTables,
  tableKeys,
  type ProbeQuery,
} from "../src/performance.ts";
import { createProber } from "../src/prober.ts";
import { ddl, plans } from "./key-cases.ts";

it.effect("rejects statements that need no schema to judge", () =>
  Effect.gen(function* () {
    for (const sql of [
      "SELECT id FROM names",
      "SELECT id FROM names WHERE id = 1 UNION ALL SELECT id FROM names WHERE id = 2",
      "SELECT id FROM names WHERE id = 1 INTERSECT SELECT id FROM names",
      "SELECT a.id FROM names a LEFT JOIN names b ON a.id = b.id WHERE b.id = 0",
      "SELECT id FROM names WHERE id IN (SELECT 1)",
    ])
      expect(yield* performanceQuery(sql), sql).toBeUndefined();
  }),
);

const schema = (statements: readonly string[]) =>
  Layer.effect(AnalysisEngine)(
    Effect.gen(function* () {
      const db = yield* Database;
      for (const sql of statements) yield* db.command(sql);
      return yield* restrictAnalysis(db);
    }),
  ).pipe(Layer.provide(Database.chdb));

const prober = Effect.acquireRelease(
  Effect.sync(() => createProber()),
  (p) => Effect.promise(() => p.close()),
);

it.live("reports filters that no index can help", () =>
  Effect.gen(function* () {
    const probe = yield* prober;
    const tables = yield* catalog,
      keys = yield* tableKeys;
    probe.open("test", yield* probeTables, false);
    for (const [expected, cases] of Object.entries(plans))
      for (const [from, params = {}] of cases) {
        const [plan] = (yield* Effect.promise(() =>
          probe.explain("test", [{ sql: "SELECT * FROM " + from, params }]),
        ))!;
        expect([...keyUse(plan).values()], from).toEqual([expected]);
      }

    const notes = (sql: string) =>
      performanceQuery(sql).pipe(
        Effect.flatMap((query) =>
          query
            ? performanceNotes(query, tables, keys, (queries: ProbeQuery[]) =>
                Effect.promise(() => probe.explain("test", queries)),
              )
            : Effect.succeed([]),
        ),
        Effect.map((found) =>
          found.map((n) => [
            n.table,
            Buffer.from(sql).toString("utf8", n.span.begin, n.span.end),
          ]),
        ),
      );
    for (const [sql, expected] of [
      ["SELECT name FROM logs WHERE amount > 5", [["logs", "amount"]]],
      ["SELECT name FROM logs l PREWHERE l.amount > 5", [["logs", "amount"]]],
      [
        "/* 🐦 */ SELECT name FROM logs WHERE lower(name) = {n:String}",
        [["logs", "name"]],
      ],
      ["SELECT id FROM prefixed WHERE name = 'x'", [["prefixed", "name"]]],
      [
        "WITH c AS (SELECT amount FROM logs) SELECT sum(amount) FROM c WHERE amount > 1",
        [["logs", "amount"]],
      ],
      [
        "SELECT n.id FROM names n JOIN logs l ON l.name = n.name WHERE n.id = 1 AND l.workspace_id = 1",
        [["names", "id"]],
      ],
      // An empty list is a sample that decides nothing.
      [
        "SELECT name FROM logs WHERE amount IN {xs:Array(Float64)}",
        [["logs", "amount"]],
      ],
      [
        "SELECT id FROM names WHERE name = coalesce({n:Nullable(String)}, name)",
        [["names", "name"]],
      ],
      [
        "SELECT id FROM names WHERE positionCaseInsensitive(name, {q:String}) > 0",
        [["names", "name"]],
      ],
      [
        "SELECT id FROM names WHERE name LIKE '%' || {q:String}",
        [["names", "name"]],
      ],
      [
        "SELECT amount, count() AS n FROM logs WHERE amount = {a:Float64} GROUP BY amount HAVING n > {min:UInt64}",
        [["logs", "amount"]],
      ],
      // A value that cancels one branch leaves the other to use the key.
      [
        "SELECT id FROM prefixed WHERE id = 7 OR (name = {n:String} AND name != 'internal')",
        [],
      ],
      [
        "SELECT id FROM prefixed WHERE id = 7 OR name = nullIf({n:String}, 'none')",
        [],
      ],
      [
        "SELECT id FROM prefixed WHERE id = 7 OR name = {n:Nullable(String)}",
        [],
      ],
      [
        "SELECT id FROM prefixed WHERE NOT (id != 7 AND name != {n:String})",
        [],
      ],
      [
        "SELECT id FROM prefixed WHERE (name = {n:String} AND name != 'internal') = 0",
        [],
      ],
      [
        "WITH (name = {n:String} AND name != 'internal') AS p SELECT id FROM prefixed WHERE id = 7 OR p",
        [],
      ],
      [
        "WITH (name = {n:String} AND name != 'internal') AS p SELECT id FROM prefixed WHERE p = 0",
        [],
      ],
      // ClickHouse drops a CTE that nothing reads.
      [
        "WITH c AS (SELECT id FROM names WHERE name = 'x') SELECT id FROM names",
        [],
      ],
      [
        "WITH names AS (SELECT id FROM names WHERE id = 1) SELECT id FROM names",
        [["names", "id"]],
      ],
      [
        "WITH c AS (SELECT id FROM names WHERE id = 1), d AS (SELECT id FROM c) SELECT id FROM d",
        [["names", "id"]],
      ],
      // Reading each part once keeps deep nesting fast.
      [
        "SELECT id FROM names WHERE " +
          "(".repeat(25) +
          "id = 1" +
          ") = 1".repeat(25),
        [["names", "id"]],
      ],
      [
        "SELECT id FROM names WHERE arrayExists(`name` -> name = 'x', ['x', 'y'])",
        [],
      ],
      [
        "SELECT id FROM (WITH c AS (SELECT id FROM names WHERE name = 'x') SELECT id FROM names) a JOIN totals AS c ON a.id = c.id",
        [],
      ],
      [
        "SELECT a.id FROM (WITH totals AS (SELECT id FROM names WHERE id = 1) SELECT id FROM names) a JOIN totals ON a.id = totals.id",
        [],
      ],
      [
        "SELECT id, 'external' AS other FROM prefixed WHERE id = 7 OR (name = coalesce({n:Nullable(String)}, other) AND name != 'internal')",
        [],
      ],
      [
        "SELECT id FROM prefixed WHERE id = 7 OR (name = coalesce({n:Nullable(String)}, name) AND name != 'internal')",
        [],
      ],
      // The outer id is the first one, which is in the key of prefixed.
      [
        "WITH t AS (SELECT a.id, b.id FROM prefixed a JOIN names b ON a.name = b.name) SELECT id FROM t WHERE id = 7",
        [],
      ],
      [
        "WITH t AS (SELECT a.*, b.id FROM prefixed a JOIN names b ON a.name = b.name) SELECT id FROM t WHERE id = 7",
        [],
      ],
      [
        "WITH t AS (SELECT a.id AS id, b.id FROM prefixed a JOIN names b ON a.name = b.name) SELECT id FROM t WHERE id = 7",
        [],
      ],
      [
        "WITH t AS (SELECT * REPLACE (a.id AS id), b.id FROM prefixed a JOIN names b ON a.name = b.name) SELECT id FROM t WHERE id = 7",
        [],
      ],
      [
        "SELECT toString(a.id AS name) AS text FROM totals a JOIN names b ON a.id = b.id WHERE name = 7",
        [],
      ],
      [
        "WITH t AS (SELECT a.id, b.id AS other FROM prefixed a JOIN names b ON a.name = b.name) SELECT id FROM t WHERE other = 7",
        [],
      ],
      [
        "WITH t(id, other) AS (SELECT a.workspace_id, b.id FROM logs a JOIN names b ON a.name = b.name) SELECT id FROM t WHERE id = 7",
        [],
      ],
      [
        "WITH t AS (SELECT *, b.id FROM prefixed a JOIN names b USING (name)) SELECT id FROM t WHERE id = 7",
        [],
      ],
      [
        "WITH t AS (SELECT toString(a.id AS amount) AS text, amount FROM prefixed a JOIN logs b ON a.name = b.name) SELECT amount FROM t WHERE amount = 7",
        [],
      ],
      [
        "WITH t(other, id) AS (SELECT id, name FROM names) SELECT id FROM t WHERE id = 'x'",
        [],
      ],
      [
        "SELECT amount FROM (SELECT a.* FROM prefixed a) p JOIN totals t ON t.id = p.id WHERE amount = 7",
        [],
      ],
      [
        "SELECT t.amount FROM (SELECT id FROM names) p JOIN totals t ON t.id = p.id WHERE t.amount = 7",
        [],
      ],
      [
        "WITH w(bucket, label) AS (SELECT id, name FROM prefixed) SELECT bucket AS found FROM w JOIN totals b ON w.bucket = b.amount WHERE found = 7",
        [],
      ],
      [
        "SELECT a.id AS amount, amount AS found FROM prefixed a JOIN totals b ON a.id = b.id WHERE found = 7",
        [],
      ],
      [
        "SELECT b.amount AS found FROM prefixed a JOIN totals b ON a.id = b.id WHERE b.amount = 7",
        [["totals", "amount"]],
      ],
      [
        "WITH j AS (SELECT a.id, b.id, b.name FROM totals a JOIN prefixed b ON a.id = b.id) SELECT j.name FROM j JOIN names b ON j.name = b.name WHERE b.id = 7",
        [],
      ],
      [
        "WITH j AS (SELECT a.id, b.id, b.name FROM totals a JOIN prefixed b ON a.id = b.id) SELECT j.name FROM j JOIN names b ON j.name = b.name WHERE j.b.id = 7",
        [],
      ],
      [
        "SELECT u.other FROM nested u JOIN names person ON u.other = person.name WHERE person.id = 7",
        [],
      ],
      [
        "SELECT count() AS total, count() FILTER (WHERE id = 7) AS matched FROM prefixed WHERE name = 'x'",
        [["prefixed", "name"]],
      ],
      ["SELECT count() FILTER (WHERE name = 'x') AS n FROM prefixed", []],
      [
        "SELECT o.other FROM orders o JOIN names person ON o.other = person.name WHERE person.id[1] = 7",
        [],
      ],
      // Neither sample yields any text, which is all that the index can use.
      [
        "SELECT id FROM searched WHERE title = JSONExtractString({filters:String}, 'title')",
        [],
      ],
      ["SELECT id FROM searched WHERE title = domain({url:String})", []],
      [
        "SELECT name FROM logs WHERE amount > toFloat64({a:UInt32}) + 1",
        [["logs", "amount"]],
      ],
      // Enum parameters. Only their own names are valid.
      [
        "SELECT id FROM tickets WHERE state = {s:Enum('', 'it\\'s')}",
        [["tickets", "state"]],
      ],
      [
        "SELECT id FROM tickets WHERE state IN {s:Array(Enum('', 'open'))}",
        [["tickets", "state"]],
      ],
      ["SELECT id FROM tickets WHERE title = {s:Enum('', 'team')}", []],
      // In a join, only a qualified name is sure to be the table's column.
      [
        "SELECT a.id FROM prefixed a JOIN totals b ON a.id = b.id WHERE amount = 7",
        [],
      ],
      [
        "SELECT amount AS amount FROM logs WHERE amount = 7",
        [["logs", "amount"]],
      ],
      [
        "SELECT id FROM prefixed WHERE (id = 7 AND name = 'x') = ({mode:String} = 'include')",
        [],
      ],
      // A projection that helps real rows is not worth it for one row.
      ["SELECT id FROM projected WHERE x = 0", []],
      ["SELECT id FROM projected WHERE x <= {x:UInt64}", []],
      // These keys help for one value.
      ["SELECT id FROM matched WHERE position(name, {t:String}) > 0", []],
      ["SELECT id FROM named WHERE name = {x:String}", []],
      ["SELECT id FROM tagged WHERE has(tags, {t:String})", []],
      [
        "SELECT id FROM names n WHERE arrayExists(n -> n.name = 'x', [CAST(tuple('x') AS Tuple(name String))])",
        [],
      ],
      // A lambda argument that shares its name with a column.
      [
        "SELECT amount FROM logs WHERE arrayExists(amount -> amount = 1, [1, 2])",
        [],
      ],
      [
        "SELECT amount FROM logs WHERE arrayExists((amount, y) -> amount = y, [1], [1])",
        [],
      ],
      // Rows decide what a subquery returns, and here they are placeholders.
      [
        "SELECT id FROM names WHERE (SELECT count() FROM logs) = 1 OR name = 'x'",
        [],
      ],
      [
        "WITH (SELECT count() FROM logs) AS n SELECT id FROM names WHERE n = 1 OR name = 'x'",
        [],
      ],
      ["SELECT id FROM names WHERE id IN (SELECT workspace_id FROM logs)", []],
      [
        "WITH c AS (SELECT 1 AS one) SELECT id FROM names WHERE 1 IN c OR name = 'x'",
        [],
      ],
      // A value that no sample uses switches part of the filter off.
      [
        "SELECT name FROM logs WHERE {kind:String} != 'workspace' OR workspace_id = 1",
        [],
      ],
      [
        "SELECT name FROM logs WHERE {f:Map(String, String)}['id'] = '' OR workspace_id = 1",
        [],
      ],
      ["SELECT id FROM names WHERE match(name, {re:String})", []],
      [
        "SELECT id FROM names WHERE name LIKE concat(substring({q:String}, 20), '%')",
        [],
      ],
      [
        "WITH {kind:String} AS kind SELECT id FROM names WHERE kind != 'name' OR name = 'x'",
        [],
      ],
      [
        "WITH 5 AS five, five + 1 AS six SELECT id FROM names WHERE six != {n:UInt8} OR name = 'x'",
        [],
      ],
      [
        "SELECT id FROM names WHERE arrayExists(x -> x = {n:UInt8}, [5]) OR name = 'x'",
        [],
      ],
      [
        "SELECT id FROM names WHERE coalesce({n:Nullable(String)}, name) != 'y' OR name = 'x'",
        [],
      ],
      // Longer text can use these indexes, and an empty value cannot.
      [
        "SELECT id FROM searched WHERE body LIKE concat('%', {q:String}, '%')",
        [],
      ],
      [
        "SELECT id FROM searched WHERE title LIKE concat('%', {q:String}, '%')",
        [],
      ],
      // No filter, or one that a different value switches on.
      ["SELECT name FROM logs", []],
      ["SELECT amount FROM logs ORDER BY amount", []],
      ["SELECT id FROM names WHERE ({n:String} = '' OR name = {n:String})", []],
      ["SELECT id FROM names WHERE name LIKE {n:String}", []],
      [
        "SELECT id FROM names WHERE ({n:Nullable(String)} IS NULL OR name = {n:Nullable(String)})",
        [],
      ],
      [
        "SELECT id FROM names WHERE (empty({n:Array(String)}) OR name IN {n:Array(String)})",
        [],
      ],
      // A filter on the optional side of an outer join runs after it.
      [
        "SELECT l.name FROM logs l LEFT JOIN names n ON n.name = l.name WHERE l.workspace_id = 1 AND n.id = 0",
        [],
      ],
      [
        "SELECT l.name FROM logs l FULL OUTER JOIN names n ON n.name = l.name WHERE l.amount = 1",
        [],
      ],
      [
        "SELECT l.amount FROM logs l LEFT JOIN logs r ON r.name = l.name WHERE r.amount = 0",
        [],
      ],
      [
        "WITH c AS (SELECT n.id AS id FROM logs l LEFT JOIN names n ON n.name = l.name) SELECT id FROM c WHERE id = 1",
        [],
      ],
      // Only one combination of values reaches the key.
      [
        "SELECT name FROM logs WHERE {all:Bool} OR empty({ids:Array(UInt64)}) OR workspace_id IN {ids:Array(UInt64)}",
        [],
      ],
      // Some values cannot be planned.
      [
        "SELECT name FROM logs WHERE length(name) > intDiv(100, {n:UInt32})",
        [],
      ],
      // A projection serves one of the reads.
      ["SELECT x FROM projected WHERE x = {x:UInt64}", []],
      [
        "SELECT name FROM logs WHERE amount = {a:Float64} LIMIT {n:UInt32} OFFSET {o:UInt32}",
        [["logs", "amount"]],
      ],
      [
        "SELECT name FROM logs WHERE amount IN ({a:Float64}, {b:Float64}, {c:Float64}, {d:Float64}, {e:Float64}, {f:Float64})",
        [],
      ],
      [
        "SELECT a.id FROM projected a JOIN projected b ON a.id = b.id WHERE a.x = 1 AND b.x + 1 = 2",
        [],
      ],
      // Reads of one table that disagree.
      [
        "SELECT a.name FROM logs a JOIN logs b ON a.name = b.name WHERE a.workspace_id = 1 AND b.amount = 1",
        [],
      ],
      ["SELECT id FROM unsorted WHERE id = 1", []],
      // The placeholder row violates its constraint.
      ["SELECT id FROM checked WHERE amount = 1", []],
      ["SELECT {c:Identifier} FROM logs WHERE amount = 1", []],
      ["INSERT INTO totals (id) SELECT {id:UInt64}", []],
      [
        "SELECT id FROM names WHERE id = 1 UNION ALL SELECT id FROM names WHERE id = 2",
        [],
      ],
      // Silenced.
      [
        "-- clickbox-ignore sorting-key: small table\nSELECT id FROM names WHERE id = 1",
        [],
      ],
      [
        "SELECT id FROM names /* clickbox-ignore sorting-key */ WHERE id = 1",
        [],
      ],
      // Another rule, or text that is not a comment.
      [
        "-- clickbox-ignore sorting-key-order\nSELECT id FROM names WHERE id = 1",
        [["names", "id"]],
      ],
      [
        "SELECT '-- clickbox-ignore sorting-key' AS x FROM names WHERE id = 1",
        [["names", "id"]],
      ],
    ] as const)
      expect(yield* notes(sql), sql).toEqual(expected);

    // Placeholder rows live in the other process.
    const db = yield* AnalysisEngine;
    expect(yield* db.rows("SELECT count() AS n FROM names", {})).toEqual([
      { n: 0 },
    ]);
    expect(
      yield* db.rows(
        "SELECT name FROM system.databases WHERE name NOT IN ('default', 'system', 'INFORMATION_SCHEMA', 'information_schema')",
        {},
      ),
    ).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(schema(ddl))),
);
