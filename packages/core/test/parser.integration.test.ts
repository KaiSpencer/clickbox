import { it, expect } from "@effect/vitest";

import { Effect } from "effect";

import { classifyMigration } from "@clickbox/core/lexer";
import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
it.effect("WASM reports the invalid token location", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(parseSql("SELECT 1 + )"));
    expect(error).toBeInstanceOf(SqlSyntaxError);
    expect(error).toMatchObject({ start: 11 });
  }),
);
it.effect(
  "lexer distinguishes statement boundaries from literal semicolons",
  () =>
    Effect.gen(function* () {
      expect(
        yield* classifyMigration(
          "/* a /* ; */ b */ INSERT INTO t VALUES ($$a;b$$);",
        ),
      ).toMatchObject({ kind: "insert" });
      yield* Effect.flip(
        classifyMigration("INSERT INTO t VALUES (';'); DROP TABLE t"),
      );
    }),
);
