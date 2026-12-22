import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { statements } from "../packages/migrations/test/statements/index.ts";
import { emptyProject, serverTests } from "./server.ts";

serverTests("Table clauses", (it) => {
  it.effect("real CREATE TABLE statements apply without drift", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      for (const { file, sql } of yield* statements)
        yield* project.addMigration(
          file.replace(/\W+/g, "_").replace(/_sql$/, ""),
          // The fixture ends the last statement itself.
          sql.join("\n").replace(/;\s*$/, ""),
        );
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("plan warns about settings that the server does not know", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const table = (name: string, setting: string) =>
        project.addMigration(
          name,
          `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id SETTINGS ${setting}`,
        );
      yield* table("known", "ttl_only_drop_parts = 1");
      // Offline replay and newer servers know this one.
      yield* table("recent", "allow_dimensions_outside_sorting_key = 1");
      const [known] = yield* project.rows(
        "SELECT toUInt32(count()) AS n FROM system.merge_tree_settings WHERE name = 'allow_dimensions_outside_sorting_key'",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      const warnings = plan.statements.map(
        (s: { warning?: string }) => s.warning,
      );
      expect(warnings).toEqual([
        undefined,
        (known as { n: number }).n
          ? undefined
          : expect.stringMatching(
              /^ClickHouse \d+\.\d+\.\S+ may reject this statement\. It does not know the setting allow_dimensions_outside_sorting_key\.$/,
            ),
      ]);
    }),
  );

  it.effect("columns that other clauses use can change afterwards", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        "CREATE TABLE t (id UInt32, d Date, n UInt16, k UInt16, m UInt64 MATERIALIZED (n + 1), y String TTL d + toIntervalDay(n), INDEX i (n) TYPE minmax, INDEX j (k) TYPE minmax, CONSTRAINT c CHECK (n < 100)) ENGINE = MergeTree ORDER BY (id) TTL d + toIntervalYear(n + 50) SETTINGS ttl_only_drop_parts = 1 COMMENT 'events'",
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(
        "INSERT INTO t (id, d, n, k) VALUES (1, today(), 7, 8)",
      );
      yield* project.addMigration(
        "change",
        "ALTER TABLE t MODIFY COLUMN k UInt32;\nALTER TABLE t RENAME COLUMN n TO total;\nALTER TABLE t DROP COLUMN m",
      );
      const planned = yield* project.exec(["migrate", "plan"]);
      yield* project.exec([
        "migrate",
        "apply",
        "--confirm",
        planned.confirmation,
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows("SELECT total, k FROM t")).toEqual([
        { total: 7, k: 8 },
      ]);
    }),
  );
});
