import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table = (indexes: string) =>
  `CREATE TABLE t (id UInt32, n UInt32, s String${indexes}) ENGINE = MergeTree ORDER BY id`;

serverTests("Index changes", (it) => {
  it.effect("adds, replaces and drops indexes on stored rows", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        table(", INDEX a n TYPE minmax, INDEX z s TYPE bloom_filter"),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(
        "INSERT INTO t SELECT number, 100000 - number, toString(number) FROM numbers(100000)",
      );
      yield* project.addMigration(
        "indexes",
        [
          "ADD INDEX b (n + 1) TYPE minmax GRANULARITY 2 AFTER a",
          "ADD INDEX IF NOT EXISTS a s TYPE set(5)",
          "DROP INDEX a",
          "ADD INDEX a id TYPE minmax FIRST",
          "DROP INDEX IF EXISTS missing",
          "DROP INDEX z",
          "RENAME COLUMN n TO total",
        ]
          .map((change) => "ALTER TABLE t " + change)
          .join(";\n"),
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.confirmation).toBeUndefined();
      const warnings = plan.statements.map(
        (s: { warning?: string }) => s.warning,
      );
      expect(warnings[0]).toMatch(/covers only new and merged rows/);
      expect(warnings[1]).toMatch(/Nothing to change/);
      expect(warnings[4]).toMatch(/Nothing to change/);
      expect(warnings[2]).toMatch(/slower without the index/);
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(
        yield* project.rows(
          "SELECT name, expr FROM system.data_skipping_indices WHERE database = currentDatabase() AND table = 't' ORDER BY name",
        ),
      ).toEqual([
        { name: "a", expr: "id" },
        { name: "b", expr: expect.stringMatching(/^\(?total \+ 1\)?$/) },
      ]);
      expect(
        yield* project.rows("SELECT id FROM t WHERE total + 1 = 8"),
      ).toEqual([{ id: 99993 }]);
    }),
  );

  it.effect("an index change with a lost reply can be resolved", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table(", INDEX a n TYPE minmax"));
      yield* project.exec(["migrate", "apply"]);
      for (const [name, change] of [
        ["add", "ADD INDEX b s TYPE bloom_filter"],
        ["drop", "DROP INDEX a"],
        // Neither changes anything, so the schema cannot prove that it ran.
        ["add_again", "ADD INDEX IF NOT EXISTS b s TYPE bloom_filter"],
        ["drop_again", "DROP INDEX IF EXISTS a"],
      ] as const) {
        yield* project.addMigration(name, "ALTER TABLE t " + change);
        yield* project.exec(["migrate", "apply"]);
        const [row] = yield* project.rows(
          `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '_${name}/migration.sql')`,
        );
        const { attempt } = row as { attempt: string };
        yield* project.command(
          `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
        );
        yield* project.exec(["migrate", "apply"], /Unknown outcome/);
        yield* project.exec(["migrate", "resolve", attempt]);
        yield* project.exec(["migrate", "apply"]);
      }
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );
});
