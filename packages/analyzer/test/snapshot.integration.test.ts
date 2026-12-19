import { it, expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { AnalysisEngine } from "@clickbox/core";
import { snapshotAnalysis } from "../src/snapshot.ts";
import { analyze } from "../src/index.ts";
import { ddl, cases, description } from "../../../e2e/native/corpus.ts";

layer(snapshotAnalysis("schema.sql", ddl.join(";\n"), true), {
  excludeTestServices: true,
})("offline SQL", (it) => {
  for (const { name, group, sql, offline, inputs } of cases) {
    it.effect(group + " / " + name, () =>
      Effect.gen(function* () {
        const db = yield* AnalysisEngine;
        const result = yield* analyze(sql).pipe(
          Effect.provideService(AnalysisEngine, {
            ...db,
            samples: { col: "id" },
          }),
        );
        expect(description(result.row)).toEqual(offline);
        expect(result.params).toEqual(inputs);
      }),
    );
  }
  it.effect("limits snapshot access", () =>
    Effect.gen(function* () {
      const db = yield* AnalysisEngine;
      expect(
        yield* db.rows(
          "SELECT toUInt32(getSetting('max_execution_time')) AS seconds,toUInt32(getSetting('max_rows_to_read')) AS rows",
          {},
        ),
      ).toEqual([{ seconds: 5, rows: 1000000 }]);
      yield* Effect.flip(db.rows("DROP TABLE events", {}));
    }),
  );
});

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
