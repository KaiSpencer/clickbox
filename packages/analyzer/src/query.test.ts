import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { parseSql } from "@clickbox/core/parser";
import { inspectQuery } from "./query.ts";

const inspect = (sql: string) =>
  parseSql(sql).pipe(
    Effect.map((tree) => () => inspectQuery(sql, tree, new Set(["my_udf"]))),
  );

it.effect("refuses a disabled function that is called by name", () =>
  Effect.gen(function* () {
    for (const fn of ["sleep", "SLEEP", "my_udf", "My_UDF"])
      for (const sql of [
        `SELECT ${fn}(id) FROM t`,
        `SELECT * APPLY(${fn}) FROM t`,
        `SELECT * APPLY ${fn} FROM t`,
        `SELECT * APPLY(${fn}, 'p_') FROM t`,
        `SELECT * APPLY(${fn}(1)) FROM t`,
        `SELECT * APPLY(x -> ${fn}(x)) FROM t`,
        `SELECT t.* APPLY(toString) APPLY(${fn}) FROM t`,
        `SELECT * EXCEPT(id) APPLY(${fn}) FROM t`,
        `SELECT COLUMNS('id') APPLY(${fn}) FROM t`,
        `SELECT COLUMNS(id, n) APPLY(${fn}) FROM t`,
        `SELECT 1 FROM t WHERE tuple(* APPLY(${fn})) = tuple(1)`,
        `SELECT arrayMap(${fn}, xs) FROM t`,
        `SELECT arrayMap(\`${fn}\`, xs) FROM t`,
        `SELECT arrayMap((${fn}) AS f, xs) FROM t`,
        `SELECT arrayMap(x -> arrayMap(${fn}, x), xs) FROM t`,
        `SELECT arraySum(${fn}, xs) FROM t`,
        `SELECT arrayPartialSort(${fn}, 1, xs) FROM t`,
        `SELECT arrayPartialSort(${fn}, untuple((1, xs))) FROM t`,
        `WITH untuple((1, xs)) AS u SELECT arrayPartialSort(${fn}, u) FROM t`,
        `SELECT arrayTopK(${fn}, *) FROM t`,
        `SELECT mapApply(${fn}, m) FROM t`,
        `SELECT id FROM t WHERE arrayExists(${fn}, xs)`,
        `WITH c AS (SELECT * APPLY(${fn}) FROM t) SELECT * FROM c`,
      ])
        expect(yield* inspect(sql), sql).toThrow(
          "Function disabled during analysis: " + fn,
        );
  }),
);

it.effect("refuses a parameter that would name a function", () =>
  Effect.gen(function* () {
    for (const sql of [
      "SELECT arrayMap({f:Identifier}, xs) FROM t",
      "SELECT arrayPartialSort({f:Identifier}, untuple((1, xs))) FROM t",
    ])
      expect(yield* inspect(sql), sql).toThrow(
        "Only column identifiers can be bound dynamically",
      );
    for (const sql of [
      "SELECT arrayMap(x -> x, {c:Identifier}) FROM t",
      "SELECT arraySum({c:Identifier}) FROM t",
      "SELECT arrayPartialSort(1, {c:Identifier}) FROM t",
    ])
      expect(yield* inspect(sql), sql).not.toThrow();
  }),
);

it.effect("allows other functions, and columns that share a name", () =>
  Effect.gen(function* () {
    for (const sql of [
      "SELECT * APPLY(sum) FROM t",
      "SELECT * APPLY(quantile(0.5)) FROM t",
      "SELECT * APPLY(toString, 'p_') FROM t",
      "SELECT * APPLY(x -> x + 1) FROM t",
      "SELECT COLUMNS('id') APPLY(toString) APPLY(length) FROM t",
      "SELECT arrayMap(toString, xs), arraySort(negate, xs) FROM t",
      // These read columns called sleep, url, file and my_udf.
      "SELECT COLUMNS(sleep, url) APPLY(max) FROM t",
      "SELECT arrayMap(x -> x, url), arrayMap(toString, file) FROM t",
      "SELECT arraySum(url), arraySort(my_udf), arrayExists(file) FROM t",
      "SELECT arrayPartialSort(1, file), arrayTopK(2, my_udf) FROM t",
      "SELECT has(url, 'a'), arrayConcat(url, file) FROM t",
    ])
      expect(yield* inspect(sql), sql).not.toThrow();
  }),
);

it.effect("needs the names of a dictionary and an attribute", () =>
  Effect.gen(function* () {
    for (const [call, reason] of [
      ["dictGet(d, 'name', id)", "the name of a dictionary in single quotes"],
      ["dictGet({d:String}, 'name', id)", "the name of a dictionary"],
      ["dictHas(concat('d', ''), id)", "the name of a dictionary"],
      ["dictGet('app.d', 'name', id)", "without the name of the database"],
      ["dictGet('d', n, id)", "the name of an attribute in single quotes"],
      ["dictGet('d', ('name', n), id)", "the name of an attribute"],
      ["dictGet('d')", "the name of an attribute"],
      ["dictIsIn('d', id, 1)", "Function disabled during analysis: dictIsIn"],
      ["arrayMap(dictHas, xs, xs)", "Function disabled during analysis"],
    ] as const)
      expect(yield* inspect(`SELECT ${call} AS x FROM t`), call).toThrow(
        reason,
      );
  }),
);

it.effect("does not promise a type behind a name for a parameter", () =>
  Effect.gen(function* () {
    const k = "tupleElement(([1], [NULL]), 1 + {i:UInt8} % 2)";
    for (const [sql, dynamic] of [
      ...["k", "upper(k)", "dictGet('d', 'name', k)"].flatMap((x) => [
        [`SELECT ${x} AS x FROM t ARRAY JOIN ${k} AS k`, true] as const,
        [`SELECT ${x} AS x FROM t WHERE (${k} AS k) = [1]`, true] as const,
        [`SELECT ${x} AS x FROM (SELECT ${k} AS k)`, true] as const,
      ]),
      [`SELECT * FROM t ARRAY JOIN ${k} AS k`, true],
      [`SELECT q AS x FROM t ARRAY JOIN ${k} AS k ARRAY JOIN [k] AS q`, true],
      ["SELECT {i:UInt8} AS k, tupleElement((1, 'x'), k) AS x", true],
      [
        "SELECT tupleElement((1, 'x'), k) AS x FROM (SELECT {i:UInt8} AS k)",
        true,
      ],
      // Scopes are not told apart, so only the name counts.
      ["SELECT id FROM (SELECT {id:UInt64} AS id)", true],
      ["SELECT {i:UInt8} AS k, id FROM t ORDER BY k", undefined],
      [`SELECT id FROM t ARRAY JOIN ${k} AS k WHERE k = 1`, undefined],
      [
        "SELECT id, k FROM t ARRAY JOIN [1, 2] AS k WHERE k = {i:UInt8}",
        undefined,
      ],
    ] as const)
      expect(
        ((yield* inspect(sql))() as { dynamic?: boolean }).dynamic,
        sql,
      ).toBe(dynamic);
  }),
);

it.effect("does not promise a type that a stored row decides", () =>
  Effect.gen(function* () {
    const zone = "dictGet('d', 'zone', 1)";
    for (const [sql, dynamic] of [
      ["SELECT dictGet('d', 'name', id) AS x FROM t", undefined],
      ["SELECT upper(dictGet('d', 'name', id)) AS x FROM t", undefined],
      ["SELECT dictGet('d', ('a', 'b'), tuple(id, 1)) AS x FROM t", undefined],
      ["SELECT dictGet('d', 'name', {id:UInt64}) AS x", undefined],
      ["SELECT dictGetOrDefault('d', 'name', 1, {y:String}) AS x", undefined],
      ["SELECT dictGet('d', 'name', 1)", undefined],
      ["SELECT id FROM t WHERE dictHas('d', {id:UInt64})", undefined],
      ["SELECT arrayMap(i -> dictGet('d', 'a', i), ids) AS x FROM t", true],
      ["WITH 1 AS k SELECT dictGet('d', 'name', k) AS x", undefined],
      // As for SELECT k, a name for a parameter is enough.
      ["WITH {i:UInt64} AS k SELECT k AS x", true],
      ["WITH {i:UInt64} AS k SELECT dictGet('d', 'name', k) AS x", true],
      // A Nullable key gives a Nullable value, and a value can decide that.
      ...["1 + {i:UInt8} % 2", "1 + dictHas('d', 1)"].flatMap((element) =>
        ["dictGet('d', 'name', k)", "dictGetOrDefault('d', 'name', id, k)"].map(
          (call) =>
            [
              `WITH tupleElement((1, NULL), ${element}) AS k SELECT ${call} AS x FROM t`,
              true,
            ] as const,
        ),
      ),
      // The name of the column contains the value.
      ["SELECT dictGet('d', 'name', {id:UInt64})", true],
      [`SELECT toDateTime(0, ${zone}) AS x`, true],
      [`SELECT toDateTime(0, ${zone})`, true],
      [`SELECT toDateTime(0, (SELECT ${zone}))`, true],
      ["SELECT toDateTime(0, dictGet('d', 'zone', {id:UInt64})) AS x", true],
      [`WITH ${zone} AS z SELECT toDateTime(0, z) AS x FROM t`, true],
      [`SELECT ${zone} AS z, toDateTime(0, z) AS x FROM t`, true],
      ["WITH 1 AS k SELECT toDateTime(0, dictGet('d', 'zone', k)) AS x", true],
      [`SELECT toDateTime(0, (SELECT ${zone} AS z)) AS x`, true],
      [
        "SELECT toDateTime(0, dictGet('d', 'zone', (SELECT max(id) FROM t))) AS x",
        true,
      ],
      // A column decides the key here, but the subquery still gives one value.
      [
        "SELECT tupleElement((1, 'x'), if((SELECT dictHas('d', number) FROM numbers(1)), 2, 1))",
        true,
      ],
      [
        "SELECT tupleElement((1, 'x'), (SELECT count() + 1 FROM t WHERE dictHas('d', id))) AS x",
        true,
      ],
      [
        "WITH (SELECT dictHas('d', number) FROM numbers(1)) AS h SELECT tupleElement((1, 'x'), h + 1) AS x",
        true,
      ],
      [
        "WITH c AS (SELECT number FROM numbers(1) WHERE dictHas('d', number)) SELECT tupleElement((1, 'x'), if((SELECT count() FROM c) = 1, 2, 1))",
        true,
      ],
      [
        "WITH c AS (SELECT id FROM t WHERE dictHas('d', id)) SELECT id FROM c",
        undefined,
      ],
      [
        "WITH i -> dictGet('d', 'zone', i) AS f SELECT toDateTime(0, f(1))",
        true,
      ],
      [
        "WITH CAST(tuple(1), 'Tuple(a UInt8)') AS k SELECT toDateTime(0, dictGet('d', 'zone', k.a))",
        true,
      ],
      ...(
        [
          ["t.id", undefined],
          ["(1, id)", undefined],
          ["CAST(id AS String)", undefined],
          ["id::String", undefined],
          ["LOWER(concat('a', code))", undefined],
          // ClickHouse can drop the column from these.
          ["if(use_default, toUInt64(1), id)", true],
          ["toTypeName(id)", true],
          ["concat(code, NULL)", true],
          ["concat(code, if(1, NULL, code))", true],
          ["CAST(NULL AS Nullable(String))", true],
          ["{id:UInt64}", true],
          ["(1, 2)", true],
          ["tuple(1, 'a')", true],
          ["[id]", true],
          ["use_default", true],
          ["`b.c`", true],
          ["t.use_default", true],
        ] as const
      ).map(
        ([key, dynamic]) =>
          [
            `WITH 1 AS use_default, 2 AS \`b.c\` SELECT upper(dictGet('d', 'name', ${key})) AS x FROM src AS t`,
            dynamic,
          ] as const,
      ),
      ...["toUInt64", "tuple"].map(
        (name) =>
          [
            `WITH i -> 1 AS ${name} SELECT upper(dictGet('d', 'name', ${name}(id))) AS x FROM t`,
            true,
          ] as const,
      ),
      // Only the key counts, not the default.
      [
        "SELECT upper(dictGetOrDefault('d', 'name', 1, code)) AS x FROM t",
        true,
      ],
      [
        "SELECT upper(dictGet('d', 'name', s.id)) AS x FROM (SELECT id FROM t) AS s",
        undefined,
      ],
      [
        "WITH c AS (SELECT dictHas('d', number) AS h FROM numbers(1)) SELECT tupleElement((1, 'x'), (SELECT h + 1 FROM c)) AS x",
        true,
      ],
      [
        "SELECT q.x FROM (SELECT dictGet('d', 'name', id) AS x FROM t) AS q",
        undefined,
      ],
      [
        "SELECT toDateTime(0, arrayMap(i -> dictGet('d', 'zone', i), [1])[1]) AS x",
        true,
      ],
    ] as const)
      expect(
        ((yield* inspect(sql))() as { dynamic?: boolean }).dynamic,
        sql,
      ).toBe(dynamic);
  }),
);
