import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { classifyMigration } from "@clickbox/core/lexer";
import { localAnalysis } from "@clickbox/migrations/local";
import { Effect } from "effect";
import { analyze } from "../src/index.ts";

const history = Effect.forEach(
  [
    "CREATE TABLE src (id UInt64) ENGINE=MergeTree ORDER BY id",
    "CREATE DICTIONARY pg (id UInt64, name String, age Nullable(UInt32)) PRIMARY KEY id SOURCE(POSTGRESQL(NAME pg_users TABLE 'users')) LAYOUT(HASHED()) LIFETIME(300)",
    "CREATE VIEW v AS SELECT dictGet('pg', 'age', id) AS age FROM src",
  ],
  (sql, i) =>
    Effect.map(classifyMigration(sql), (step) => ({
      ...step,
      sql,
      path: `${i}/migration.sql`,
      digest: "test",
    })),
);

it.layer(platform, { excludeTestServices: true })("dictionaries", (it) => {
  it.effect("gives lookups their types without a source", () =>
    Effect.gen(function* () {
      const steps = yield* history;
      yield* Effect.gen(function* () {
        const types = (sql: string) =>
          Effect.map(analyze(sql), (found) =>
            "dynamic" in found && found.dynamic ? "unknown" : found.row,
          );
        expect(
          yield* types(
            "SELECT dictGet('pg', 'name', id) AS name, dictGet('pg', ('name', 'age'), id) AS both, dictGetOrNull('pg', 'name', id) AS maybe, dictHas('pg', id) AS known, v.age AS age FROM src CROSS JOIN v",
          ),
        ).toEqual({
          name: "String",
          both: expect.stringMatching(
            /^Tuple\(\s*name String,\s*age Nullable\(UInt32\)\)$/,
          ),
          maybe: "Nullable(String)",
          known: "UInt8",
          age: "Nullable(UInt32)",
        });
        expect(
          yield* types("SELECT dictGet('pg', 'age', {id:UInt64}) AS age"),
        ).toEqual({ age: "Nullable(UInt32)" });
        expect(
          yield* types(
            "SELECT toDateTime(0, dictGetOrDefault('pg', 'name', 1, 'UTC')) AS x",
          ),
        ).toBe("unknown");
        for (const call of [
          "dictGet('nope', 'name', id)",
          "dictGet('pg', 'nope', id)",
          "dictGetUInt32('pg', 'name', id)",
        ])
          yield* Effect.flip(analyze(`SELECT ${call} AS x FROM src`));
        for (const sql of [
          "SELECT dictHas('nope', id) AS x FROM src",
          "SELECT id FROM src WHERE dictHas('nope', id)",
          "SELECT id FROM src WHERE dictHas('src', id)",
        ])
          expect(yield* Effect.flip(analyze(sql)), sql).toMatchObject({
            cause: expect.stringMatching(/^No dictionary (nope|src) exists/),
          });
      }).pipe(Effect.provide(localAnalysis(steps)));
    }),
  );
});
