import { expect, layer } from "@effect/vitest";
import { AnalysisEngine, Database } from "@clickbox/core";
import { Effect } from "effect";
import { analyze } from "../src/index.ts";

layer(Database.chdb, { excludeTestServices: true })(
  "offline Enum parameters",
  (it) => {
    it.effect("describes nested names that need quotes and escapes", () =>
      Effect.gen(function* () {
        const db = yield* Database;
        for (const name of ["open", "it\\'s", "a\\\\b", "a\\nb", ""])
          for (const [type, column] of [
            ["E", "String"],
            ["Nullable(E)", "Nullable(String)"],
            ["Array(E)", "Array(String)"],
            ["Tuple(E, UInt8)", "Tuple(String, UInt8)"],
            ["Tuple(Nullable(E), UInt8)", "Tuple(Nullable(String), UInt8)"],
          ] as const) {
            const declared = type.replace("E", `Enum('${name}', 'other')`);
            const result = yield* analyze(`SELECT {p:${declared}} AS p`).pipe(
              Effect.provideService(AnalysisEngine, db),
            );
            expect(result, declared).toMatchObject({ row: { p: column } });
          }
      }),
    );
  },
);
