import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table = (projections: string, end = "MergeTree ORDER BY id") =>
  `CREATE TABLE t (id UInt32, n UInt32, s String${projections}) ENGINE = ${end}`;
const daily = "PROJECTION p (SELECT n, count() GROUP BY n)";
const mode = "deduplicate_merge_projection_mode";

const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  yield* p.fs.remove(p.dir + "/schema/events.sql");
  const apply = Effect.gen(function* () {
    const { confirmation } = yield* p.exec(["migrate", "plan"]);
    yield* p.exec([
      "migrate",
      "apply",
      ...(confirmation ? ["--confirm", confirmation] : []),
    ]);
    return !!confirmation;
  });
  // Confirm what one of these commands would do.
  const confirmed = (args: string[]) =>
    Effect.gen(function* () {
      const preview = yield* p.exec(args);
      yield* p.exec([...args, "--confirm", preview.confirmation]);
      return preview;
    });
  return {
    ...p,
    apply,
    confirmed,
    schema: (sql: string) => p.file("schema/t.sql", sql + ";\n"),
    generate: (name: string, ...options: string[]) =>
      p.exec(["migrate", "generate", name, ...options]),
    clean: Effect.gen(function* () {
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
    projections: Effect.map(
      p.rows(
        "SELECT name FROM system.projections WHERE database = currentDatabase() AND table = 't' ORDER BY name",
      ),
      (rows) => (rows as { name: string }[]).map((row) => row.name),
    ),
  };
});
const fill =
  "INSERT INTO t SELECT number, number % 10, toString(number) FROM numbers(1000)";

serverTests("Projection changes", (it) => {
  it.effect("adds and drops projections on stored rows", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration(
        "initial",
        table(", PROJECTION z (SELECT s ORDER BY s)"),
      );
      yield* p.apply;
      yield* p.command(fill);
      yield* p.addMigration(
        "projections",
        [
          "ADD PROJECTION IF NOT EXISTS p (SELECT n, count() GROUP BY n) FIRST",
          "ADD PROJECTION IF NOT EXISTS p (SELECT s ORDER BY s)",
          "ADD PROJECTION `by n` (SELECT * ORDER BY n) AFTER p",
          "DROP PROJECTION z",
          "DROP PROJECTION IF EXISTS missing",
        ]
          .map((change) => "ALTER TABLE t " + change)
          .join(";\n"),
      );
      const { statements } = yield* p.exec(["migrate", "plan"]);
      const warnings = statements.map((s: any) => s.warning);
      expect(warnings[0]).toContain(
        "only rows that are inserted from now on. To build it for the others too, run ALTER TABLE t MATERIALIZE PROJECTION p afterwards.",
      );
      expect(warnings[1]).toMatch(/Nothing to change/);
      expect(warnings[4]).toMatch(/Nothing to change/);
      expect(warnings[2]).toContain("MATERIALIZE PROJECTION `by n` ");
      expect(warnings[3]).toMatch(/slower without the projection/);
      // The table already had one, so DELETE FROM failed before.
      expect(warnings.join()).not.toContain("DELETE FROM");
      expect(yield* p.apply).toBe(false);
      yield* p.clean;
      expect(yield* p.projections).toEqual(["by n", "p"]);

      // The printed statements work.
      for (const warning of [warnings[0], warnings[2]])
        yield* p.command(
          /ALTER TABLE t MATERIALIZE PROJECTION (`.*?`|\w+)/.exec(warning)![0] +
            " SETTINGS mutations_sync = 1",
        );
      expect(
        yield* p.rows(
          "SELECT n, toUInt32(count()) AS c FROM t GROUP BY n ORDER BY n LIMIT 1 SETTINGS force_optimize_projection = 1",
        ),
      ).toEqual([{ n: 0, c: 100 }]);
      yield* p.clean;
    }),
  );

  it.effect("generate adds, replaces and drops projections, and reverts", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.schema(table(""));
      yield* p.generate("initial");
      yield* p.apply;
      yield* p.command(fill);

      yield* p.schema(table(`, ${daily}, PROJECTION q (SELECT * ORDER BY s)`));
      const added = yield* p.generate("add");
      expect(added.sql).toEqual([
        "ALTER TABLE t ADD PROJECTION p (SELECT n, count() GROUP BY n);",
        "ALTER TABLE t ADD PROJECTION q (SELECT * ORDER BY s);",
      ]);
      expect(added.risks.join()).toMatch(
        /only rows that are inserted from now/,
      );
      // Only the first one makes DELETE FROM fail.
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(
        plan.statements.map((s: any) => /DELETE FROM t fails/.test(s.warning)),
      ).toEqual([true, false]);
      expect(yield* p.apply).toBe(true);
      yield* p.clean;

      yield* p.schema(
        table(
          ", PROJECTION p (SELECT n, sum(id) GROUP BY n), PROJECTION q (SELECT * ORDER BY s)",
        ),
      );
      expect((yield* p.generate("replace")).sql).toEqual([
        "ALTER TABLE t DROP PROJECTION p;",
        "ALTER TABLE t ADD PROJECTION p (SELECT n, sum(id) GROUP BY n) FIRST;",
      ]);
      expect(yield* p.apply).toBe(false);
      yield* p.clean;

      // A new order, and then a new name for a column.
      const q = "PROJECTION q (SELECT * ORDER BY s)";
      for (const [i, projections] of [
        `${q}, PROJECTION p (SELECT n, sum(id) GROUP BY n)`,
        `${q}, PROJECTION p (SELECT n AS x, sum(id) GROUP BY n)`,
        `PROJECTION p (SELECT n AS y, sum(id) GROUP BY n), ${q}`,
      ].entries()) {
        yield* p.schema(table(", " + projections));
        const { sql } = yield* p.generate("order" + i);
        expect(sql).toHaveLength(2);
        expect(sql[0]).toBe("ALTER TABLE t DROP PROJECTION p;");
        yield* p.apply;
        yield* p.clean;
      }

      // The parser reads both of these as the same number.
      for (const [i, end] of ["2", "3"].entries()) {
        yield* p.schema(
          table(
            `, PROJECTION p (SELECT n, sum(id + 900719925474099${end}) GROUP BY n), PROJECTION q (SELECT * ORDER BY s)`,
          ),
        );
        expect((yield* p.generate("number" + i)).sql).toHaveLength(2);
        yield* p.apply;
        yield* p.clean;
      }

      // ClickHouse renames no column that a projection uses.
      yield* p.schema(
        table(
          ", PROJECTION p (SELECT total, sum(id) GROUP BY total), PROJECTION q (SELECT * ORDER BY s)",
        ).replace("n UInt32", "total UInt32"),
      );
      expect(
        (yield* p.generate("rename", "--rename", "t.n=total")).sql,
      ).toEqual([
        "ALTER TABLE t DROP PROJECTION p;",
        "ALTER TABLE t DROP PROJECTION q;",
        "ALTER TABLE t RENAME COLUMN n TO total;",
        "ALTER TABLE t ADD PROJECTION p (SELECT total, sum(id) GROUP BY total);",
        "ALTER TABLE t ADD PROJECTION q (SELECT * ORDER BY s);",
      ]);
      yield* p.apply;
      yield* p.clean;

      yield* p.schema(table("").replace("n UInt32", "total UInt32"));
      const dropped = yield* p.generate("drop");
      expect(dropped.sql).toHaveLength(2);
      yield* p.apply;
      yield* p.clean;
      const name = dropped.path.split("/").at(-2);
      expect((yield* p.exec(["migrate", "revert", name])).sql).toEqual([
        "ALTER TABLE t ADD PROJECTION p (SELECT total, sum(id) GROUP BY total);",
        "ALTER TABLE t ADD PROJECTION q (SELECT * ORDER BY s);",
      ]);
      yield* p.apply;
      expect(yield* p.projections).toEqual(["p", "q"]);
      yield* p.clean;
    }),
  );

  it.effect("a projection on a table that removes rows needs a setting", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const replacing = "ReplacingMergeTree ORDER BY id";
      yield* p.schema(table("", replacing));
      yield* p.generate("initial");
      yield* p.apply;
      yield* p.schema(
        table(`, ${daily}`, `${replacing} SETTINGS ${mode} = 'ignore'`),
      );
      yield* p.exec(
        ["migrate", "generate", "wrong"],
        /can keep rows that a merge removes.*Use 'rebuild'/s,
      );
      yield* p.schema(
        table(`, ${daily}`, `${replacing} SETTINGS ${mode} = 'rebuild'`),
      );
      // ClickHouse refuses them in the other order.
      expect((yield* p.generate("add")).sql).toEqual([
        `ALTER TABLE t MODIFY SETTING ${mode} = 'rebuild';`,
        "ALTER TABLE t ADD PROJECTION p (SELECT n, count() GROUP BY n);",
      ]);
      yield* p.apply;
      yield* p.clean;

      yield* p.schema(table("", replacing));
      expect((yield* p.generate("drop")).sql).toEqual([
        "ALTER TABLE t DROP PROJECTION p;",
        `ALTER TABLE t RESET SETTING ${mode};`,
      ]);
      yield* p.apply;
      yield* p.clean;
    }),
  );

  // These worked before Clickbox knew projections, so a new target needs them.
  it.effect("still applies settings that make projections unsafe", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const end = (value: string) =>
        `ReplacingMergeTree ORDER BY id SETTINGS ${mode} = '${value}', lightweight_mutation_projection_mode = 'drop'`;
      yield* p.addMigration("initial", table(`, ${daily}`, end("ignore")));
      yield* p.addMigration(
        "settings",
        [
          `MODIFY SETTING ${mode} = 'throw'`,
          `MODIFY SETTING ${mode} = 'ignore'`,
          "RESET SETTING lightweight_mutation_projection_mode",
        ]
          .map((change) => "ALTER TABLE t " + change)
          .join(";\n"),
      );
      const { statements, confirmation } = yield* p.exec(["migrate", "plan"]);
      expect(confirmation).toBeUndefined();
      for (const [i, text] of [
        /can keep rows that a merge removes/,
        /cannot create a ReplacingMergeTree table that has a projection/,
        /can keep rows that a merge removes/,
        /DELETE FROM t fails/,
      ].entries())
        expect(statements[i].warning).toMatch(text);
      yield* p.apply;
      yield* p.clean;
    }),
  );

  it.effect("DELETE FROM fails unless the table says what to do", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("initial", table(""));
      yield* p.apply;
      yield* p.command(fill);
      yield* p.command("DELETE FROM t WHERE id = 1");
      yield* p.addMigration("add", `ALTER TABLE t ADD ${daily}`);
      yield* p.exec(["migrate", "apply"], /require current approval/);
      expect(yield* p.apply).toBe(true);
      yield* p.command(fill);
      const failed = yield* Effect.flip(
        p.command("DELETE FROM t WHERE id = 2"),
      );
      expect(failed.reason).toBe("SUPPORT_IS_DISABLED");
      yield* p.addMigration(
        "allow",
        "ALTER TABLE t MODIFY SETTING lightweight_mutation_projection_mode = 'rebuild'",
      );
      expect(yield* p.apply).toBe(false);
      yield* p.command("DELETE FROM t WHERE id = 2");

      // With the setting there is nothing to approve.
      yield* p.addMigration(
        "again",
        `ALTER TABLE t DROP PROJECTION p;\nALTER TABLE t ADD PROJECTION q (SELECT s ORDER BY s)`,
      );
      expect(yield* p.apply).toBe(false);
    }),
  );

  it.effect("accept, restore and push change projections", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.schema(table(""));
      yield* p.generate("initial");
      yield* p.apply;
      yield* p.command(fill);

      yield* p.command(`ALTER TABLE t ADD ${daily}`);
      yield* p.exec(["schema", "diff"], /PROJECTION p/);
      expect((yield* p.confirmed(["schema", "restore"])).sql).toEqual([
        "ALTER TABLE t DROP PROJECTION p;",
      ]);
      expect(yield* p.projections).toEqual([]);
      yield* p.clean;

      yield* p.command(`ALTER TABLE t ADD ${daily}`);
      expect((yield* p.confirmed(["schema", "accept"])).sql).toEqual([
        "ALTER TABLE t ADD PROJECTION p (SELECT n, count() GROUP BY n);",
      ]);
      yield* p.clean;

      yield* p.command("ALTER TABLE t DROP PROJECTION p");
      expect((yield* p.confirmed(["schema", "restore"])).sql).toEqual([
        "ALTER TABLE t ADD PROJECTION p (SELECT n, count() GROUP BY n);",
      ]);
      yield* p.clean;

      yield* p.schema(table(", PROJECTION q (SELECT s ORDER BY s)"));
      expect((yield* p.confirmed(["schema", "push"])).sql).toEqual([
        "ALTER TABLE t DROP PROJECTION p;",
        "ALTER TABLE t ADD PROJECTION q (SELECT s ORDER BY s);",
      ]);
      expect(yield* p.projections).toEqual(["q"]);
    }),
  );

  it.effect("push and restore warn about an unsafe merge mode", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const replacing = (value: string) =>
        table(
          `, ${daily}`,
          `ReplacingMergeTree ORDER BY id SETTINGS ${mode} = '${value}'`,
        );
      const warning = /t: .*can keep rows that a merge removes/;
      yield* p.addMigration("initial", replacing("ignore"));
      yield* p.apply;
      yield* p.command(`ALTER TABLE t MODIFY SETTING ${mode} = 'rebuild'`);
      const restored = yield* p.confirmed(["schema", "restore"]);
      expect(restored.sql).toHaveLength(1);
      expect(restored.risks.join()).toMatch(warning);

      yield* p.addMigration(
        "rebuild",
        `ALTER TABLE t MODIFY SETTING ${mode} = 'rebuild'`,
      );
      yield* p.apply;
      yield* p.schema(replacing("ignore"));
      const { risks } = yield* p.exec(["schema", "push"]);
      expect(risks.join()).toMatch(warning);
    }),
  );

  it.effect("a projection change with a lost reply can be resolved", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("initial", table(`, ${daily}`));
      yield* p.apply;
      yield* p.command(fill);
      for (const [name, change] of [
        ["add", "ADD PROJECTION q (SELECT s ORDER BY s)"],
        ["drop", "DROP PROJECTION p"],
        // Neither changes anything, so the schema cannot prove that it ran.
        [
          "nothing",
          "DROP PROJECTION IF EXISTS p, ADD PROJECTION IF NOT EXISTS q (SELECT s ORDER BY s)",
        ],
      ] as const) {
        yield* p.addMigration(name, "ALTER TABLE t " + change);
        yield* p.apply;
        const [row] = yield* p.rows(
          `SELECT attempt FROM ${p.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '_${name}/migration.sql')`,
        );
        const { attempt } = row as { attempt: string };
        yield* p.command(
          `ALTER TABLE ${p.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
        );
        yield* p.exec(["migrate", "apply"], /Unknown outcome/);
        yield* p.exec(["migrate", "resolve", attempt]);
        yield* p.exec(["migrate", "apply"]);
      }
      yield* p.clean;
    }),
  );
});
