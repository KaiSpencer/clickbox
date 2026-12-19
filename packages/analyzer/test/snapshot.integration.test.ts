import { it, expect } from "@effect/vitest";
import { Effect } from "effect";
import { AnalysisEngine } from "@clickbox/core";
import { snapshotAnalysis } from "../src/snapshot.ts";
import { analyze } from "../src/index.ts";
import { ddl, cases } from "../../../e2e/native/corpus.ts";

it.live("describes the read corpus against a standalone snapshot", () =>
  Effect.gen(function* () {
    const db = yield* AnalysisEngine;
    for (const [key, { sql }] of Object.entries(cases)) {
      const result = yield* Effect.result(
        analyze(sql).pipe(
          Effect.provideService(AnalysisEngine, {
            ...db,
            samples: { col: "id" },
          }),
        ),
      );
      if (result._tag === "Failure")
        throw Error(key + " " + JSON.stringify(result.failure));
      if (key === "leftjoin")
        expect(result.success.row["s.name"]).toBe("Nullable(String)");
    }
    expect(
      yield* db.rows(
        "SELECT toUInt32(getSetting('max_execution_time')) AS seconds,toUInt32(getSetting('max_rows_to_read')) AS rows",
        {},
      ),
    ).toEqual([{ seconds: 5, rows: 1000000 }]);
    yield* Effect.flip(db.rows("DROP TABLE events", {}));
  }).pipe(
    Effect.provide(snapshotAnalysis("schema.sql", ddl.join(";\n"), true)),
  ),
);

it.live.each([
  "DROP TABLE t",
  "CREATE TABLE t (id UInt64) ENGINE=URL('x',CSV)",
  "CREATE VIEW v AS SELECT * FROM url('x')",
  "CREATE TABLE t AS SELECT 1 AS x",
  "CREATE TABLE t (id String DEFAULT file('x')) ENGINE=Memory",
])("rejects snapshot %s", (sql) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      AnalysisEngine.pipe(Effect.provide(snapshotAnalysis("schema.sql", sql))),
    );
    expect(error._tag).toBe("InvalidMigration");
  }),
);
