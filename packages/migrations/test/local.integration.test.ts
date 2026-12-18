import { expect, it } from "@effect/vitest";
import { AnalysisEngine } from "@clickbox/core";
import { classifyMigration } from "@clickbox/core/lexer";
import { Effect } from "effect";
import { localAnalysis, validateReplay } from "../src/local.ts";

const fixture = Effect.fn("fixture")(function* (sql: string) {
  return {
    ...(yield* classifyMigration(sql)),
    sql,
    path: "001_fixture.sql",
    digest: "test",
  };
});

it.effect.each([
  "CREATE TABLE t (x String) ENGINE=URL('https://example.invalid', CSV)",
  "CREATE TABLE t (x String DEFAULT 'secret') ENGINE=Memory",
  "CREATE TABLE t (x String) ENGINE=Memory AS SELECT 'secret' AS x",
  "CREATE TABLE t (x UInt64) ENGINE=MergeTree ORDER BY rand()",
  "INSERT INTO t SELECT * FROM s3('https://example.invalid')",
  "INSERT INTO t VALUES (now())",
  "INSERT INTO FUNCTION file('sample.csv', CSV) VALUES (1)",
])("rejects unsupported automatic replay before execution: %s", (sql) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(validateReplay([yield* fixture(sql)]));
    expect(error).toMatchObject({
      _tag: "InvalidMigration",
      path: "001_fixture.sql",
    });
  }),
);

it.live(
  "preserves native nullable columns, tuple ordering and literal strings",
  () =>
    Effect.gen(function* () {
      const steps = [
        yield* fixture(
          "CREATE TABLE t (x Nullable(String)) ENGINE=MergeTree() ORDER BY tuple()",
        ),
        yield* fixture("INSERT INTO t (x) VALUES ('a; b'), (NULL)"),
      ];
      yield* Effect.gen(function* () {
        const engine = yield* AnalysisEngine;
        expect(
          yield* engine.rows(
            "SELECT x, toTypeName(x) AS kind FROM t ORDER BY x",
            {},
          ),
        ).toEqual([
          { x: "a; b", kind: "Nullable(String)" },
          { x: null, kind: "Nullable(String)" },
        ]);
      }).pipe(Effect.provide(localAnalysis(steps)));
    }),
);
