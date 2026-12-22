import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table =
  "CREATE TABLE t (id UInt32, a UInt32, b String, c UInt8, INDEX i c TYPE minmax) ENGINE = MergeTree ORDER BY id";
const start = Effect.gen(function* () {
  const project = yield* emptyProject;
  yield* project.addMigration("initial", table);
  yield* project.exec(["migrate", "apply"]);
  yield* project.command("INSERT INTO t VALUES (1, 2, 'x', 3)");
  const apply = Effect.gen(function* () {
    const { confirmation } = yield* project.exec(["migrate", "plan"]);
    return yield* project.exec([
      "migrate",
      "apply",
      ...(confirmation ? ["--confirm", confirmation] : []),
    ]);
  });
  // As if the reply of the last statement had been lost.
  const forget = Effect.gen(function* () {
    const [row] = yield* project.rows(
      `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND path LIKE '%_change/%'`,
    );
    const { attempt } = row as { attempt: string };
    yield* project.command(
      `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
    );
    yield* project.exec(["migrate", "apply"], /Unknown outcome/);
    return attempt;
  });
  return { ...project, apply, forget };
});

serverTests("Several actions in one ALTER TABLE", (it) => {
  it.effect("run as one statement with one approval", () =>
    Effect.gen(function* () {
      const project = yield* start;
      yield* project.addMigration(
        "change",
        "ALTER TABLE t ADD COLUMN d UInt32 DEFAULT a AFTER a, RENAME COLUMN b TO e, DROP INDEX IF EXISTS i, DROP COLUMN c, MODIFY SETTING merge_with_ttl_timeout = 3600 SETTINGS mutations_sync = 2",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.pending).toBe(1);
      expect(plan.changes).toMatchObject([
        {
          kind: "alter",
          dataImpact: "destructive",
          approval: true,
          actions: [
            { kind: "addColumn", approval: false },
            { kind: "renameColumn" },
            { kind: "dropIndex" },
            { kind: "dropColumn", column: "c", approval: true },
            { kind: "modifySetting" },
          ],
        },
      ]);
      expect(plan.statements.at(-1).warning).toBe(
        "Queries may be slower without the index. Stored values will be lost.",
      );
      yield* project.exec(["migrate", "apply"], /require current approval/);
      expect((yield* project.apply).applied).toHaveLength(1);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows("SELECT * FROM t")).toEqual([
        { id: 1, a: 2, d: 2, e: "x" },
      ]);
      const [row] = yield* project.rows(
        `SELECT toUInt32(uniqExact(attempt)) AS attempts, toUInt32(count()) AS events FROM ${project.journal} WHERE database_name = currentDatabase() AND path LIKE '%_change/%'`,
      );
      expect(row).toEqual({ attempts: 1, events: 2 });
    }),
  );

  it.effect("a lost reply is resolved only if every action is there", () =>
    Effect.gen(function* () {
      const project = yield* start;
      yield* project.addMigration(
        "change",
        "ALTER TABLE t ADD COLUMN d UInt32, COMMENT COLUMN b 'text'",
      );
      yield* project.apply;
      const attempt = yield* project.forget;
      const resolve = ["migrate", "resolve", attempt];
      yield* project.command("ALTER TABLE t COMMENT COLUMN b ''");
      yield* project.exec(resolve, /Cannot prove the intended change/);
      yield* project.command("ALTER TABLE t COMMENT COLUMN b 'text'");
      // The same definition under the same name is not the same table.
      yield* project.command("CREATE TABLE other AS t");
      yield* project.command("EXCHANGE TABLES t AND other");
      yield* project.exec(resolve, /change on the original table/);
      yield* project.command("EXCHANGE TABLES t AND other");
      yield* project.command("DROP TABLE other SYNC");
      yield* project.exec(resolve);
      expect((yield* project.exec(["migrate", "apply"])).applied).toEqual([]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a setting that the server does not know changes nothing", () =>
    Effect.gen(function* () {
      const project = yield* start;
      const setting = "allow_dimensions_outside_sorting_key";
      const known = yield* project.rows(
        `SELECT 1 FROM system.merge_tree_settings WHERE name = '${setting}'`,
      );
      const name = yield* project.addMigration(
        "change",
        `ALTER TABLE t ADD COLUMN d UInt32, MODIFY SETTING ${setting} = 1`,
      );
      if (known.length) yield* project.apply;
      else {
        yield* project.exec(
          ["migrate", "apply"],
          /rejected this statement .* and changed nothing/,
        );
        expect(
          yield* project.rows(
            "SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 't' AND name = 'd'",
          ),
        ).toEqual([]);
        yield* project.file(
          `migrations/${name}/migration.sql`,
          "ALTER TABLE t ADD COLUMN d UInt32, MODIFY SETTING ttl_only_drop_parts = 1",
        );
        yield* project.apply;
      }
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a view that no migration created still blocks the drop", () =>
    Effect.gen(function* () {
      const project = yield* start;
      yield* project.command(
        "CREATE TABLE d (b String) ENGINE = MergeTree ORDER BY b",
      );
      yield* project.command(
        "CREATE MATERIALIZED VIEW v TO d AS SELECT b FROM t",
      );
      yield* project.addMigration(
        "change",
        "ALTER TABLE t COMMENT COLUMN a 'x', DROP COLUMN b",
      );
      yield* project.exec(
        ["migrate", "plan"],
        /remove dependent objects first/,
      );
    }),
  );
});
