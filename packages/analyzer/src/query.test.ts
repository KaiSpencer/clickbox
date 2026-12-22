import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { parseSql } from "@clickbox/core/parser";
import { inspectQuery } from "./query.ts";

const inspect = (sql: string) =>
  parseSql(sql).pipe(
    Effect.map((tree) => () => inspectQuery(sql, tree, new Set(["my_udf"]))),
  );

it.effect("refuses a disabled function that APPLY calls", () =>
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
        `WITH c AS (SELECT * APPLY(${fn}) FROM t) SELECT * FROM c`,
      ])
        expect(yield* inspect(sql), sql).toThrow(
          "Function disabled during analysis: " + fn,
        );
  }),
);

it.effect("allows other functions in APPLY", () =>
  Effect.gen(function* () {
    for (const sql of [
      "SELECT * APPLY(sum) FROM t",
      "SELECT * APPLY(quantile(0.5)) FROM t",
      "SELECT * APPLY(toString, 'p_') FROM t",
      "SELECT * APPLY(x -> x + 1) FROM t",
      "SELECT COLUMNS('id') APPLY(toString) APPLY(length) FROM t",
      // Only the function is checked, not a column of the same name.
      "SELECT COLUMNS(sleep, url) APPLY(max) FROM t",
    ])
      expect(yield* inspect(sql), sql).not.toThrow();
  }),
);
