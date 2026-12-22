import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { createUsers, emptyProject, role, serverTests } from "./server.ts";

const table =
  "CREATE TABLE t (id UInt32, a UInt32, b String) ENGINE = MergeTree ORDER BY id";
const nothing = /^Nothing to drop\./;

serverTests("IF EXISTS and SETTINGS", (it) => {
  it.effect("a script that drops before it creates needs no approval", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [
          "DROP VIEW IF EXISTS v",
          "DROP TABLE IF EXISTS t",
          table,
          "ALTER TABLE t DROP COLUMN IF EXISTS old",
        ].join(";\n"),
      );
      yield* project.file("schema/events.sql", table);
      yield* project.exec(["migrate", "check"]);
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.confirmation).toBeUndefined();
      expect(
        plan.statements.map((s: { warning?: string }) =>
          nothing.test(s.warning ?? ""),
        ),
      ).toEqual([true, true, false, true]);
      expect((yield* project.exec(["migrate", "apply"])).applied).toHaveLength(
        4,
      );
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect.each(["DROP TABLE IF EXISTS mine", "DROP VIEW IF EXISTS mine"])(
    "%s keeps a table that no migration created",
    (sql) =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        yield* project.command(
          "CREATE TABLE mine (id UInt32) ENGINE = MergeTree ORDER BY id",
        );
        yield* project.command("INSERT INTO mine VALUES (1)");
        yield* project.addMigration("initial", [table, sql].join(";\n"));
        for (const command of ["plan", "apply"])
          yield* project.exec(
            ["migrate", command],
            /Existing unmanaged object mine/,
          );
        expect(yield* project.rows("SELECT id FROM mine")).toEqual([{ id: 1 }]);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "an object that the account cannot see is not taken for absent",
    () =>
      Effect.gen(function* () {
        const project = yield* emptyProject;
        yield* project.addMigration("initial", table);
        yield* project.exec(["migrate", "apply"]);
        yield* project.command("CREATE TABLE mine (id UInt32) ENGINE = Memory");
        yield* project.addMigration("drop", "DROP TABLE IF EXISTS mine");
        const [row] = yield* project.rows("SELECT currentDatabase() AS name");
        const { name } = row as { name: string };
        const user = yield* role(project.url, [
          `ALL ON ${name}.t`,
          `ALL ON ${project.journal}`,
          `ALL ON ${project.backfills}`,
        ]);
        for (const command of ["plan", "apply"])
          yield* clickboxJson(
            ["migrate", command, project.migrations],
            user.url,
            /Missing grant SHOW TABLES ON mine/,
            project.cwd,
          );
      }),
  );

  it.effect("a migration that dropped nothing can be reverted", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      const migration = yield* project.addMigration(
        "column",
        "DROP TABLE IF EXISTS obsolete;\nALTER TABLE t ADD COLUMN c UInt8",
      );
      const { sql } = yield* project.exec([
        "migrate",
        "revert",
        migration,
        "--allow-destructive",
        "--preview",
      ]);
      expect(sql).toEqual(["ALTER TABLE t DROP COLUMN c;"]);
    }),
  );

  it.effect("dropping something that exists still needs approval", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.addMigration(
        "drops",
        [
          "ALTER TABLE t DROP COLUMN IF EXISTS a SETTINGS alter_sync = 2, mutations_sync = 2",
          "ALTER TABLE t DROP COLUMN IF EXISTS a",
        ].join(";\n"),
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(
        plan.statements.slice(-2).map((s: { warning: string }) => s.warning),
      ).toEqual([
        "Stored values will be lost.",
        expect.stringMatching(nothing),
      ]);
      yield* project.exec(["migrate", "apply"], /require current approval/);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      yield* project.addMigration("table", "DROP TABLE IF EXISTS t");
      yield* project.exec(["migrate", "apply"], /require current approval/);
      const { confirmation } = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", confirmation]);
      expect(yield* project.rows("SHOW TABLES LIKE 't'")).toEqual([]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("an interrupted drop of nothing is resolved without a change", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [table, "DROP TABLE IF EXISTS mine"].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      const [row] = yield* project.rows(
        `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '#00000002')`,
      );
      const { attempt } = row as { attempt: string };
      yield* project.command(
        `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
      );
      yield* project.exec(["migrate", "apply"], /Unknown outcome/);
      yield* project.command(
        "CREATE TABLE mine (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      yield* project.exec(
        ["migrate", "resolve", attempt],
        /mine exists, but no migration created it/,
      );
      yield* project.command("DROP TABLE mine SYNC");
      yield* project.exec(["migrate", "resolve", attempt]);
      expect((yield* project.exec(["migrate", "apply"])).applied).toEqual([]);
    }),
  );

  it.effect("ALTER statements can say how long ClickHouse waits", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO t VALUES (1, 2, 'x')");
      yield* project.addMigration(
        "changes",
        [
          "ADD COLUMN c String DEFAULT 'y'",
          "MODIFY COLUMN a UInt64",
          "MODIFY COLUMN b CODEC(ZSTD(3))",
          "COMMENT COLUMN b 'text'",
          "ADD INDEX i a TYPE minmax",
          "DROP INDEX IF EXISTS i",
          "MODIFY SETTING merge_with_ttl_timeout = 3600",
          "RESET SETTING merge_with_ttl_timeout",
          "RENAME COLUMN c TO d",
        ]
          .map(
            (action, i) =>
              `ALTER TABLE t ${action} SETTINGS ${i % 2 ? "mutations_sync = 2" : "alter_sync = 2"}`,
          )
          .join(";\n"),
      );
      const { confirmation } = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(
        yield* project.rows("SELECT toUInt32(a) AS a, b, d FROM t"),
      ).toEqual([{ a: 2, b: "x", d: "y" }]);
    }),
  );
});
