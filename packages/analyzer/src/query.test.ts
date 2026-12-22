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
