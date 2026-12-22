import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table =
  "CREATE TABLE t (id UInt32, s String COMMENT 'was', v Float64 CODEC(ZSTD(1)), n UInt16 DEFAULT 1 + 1 CODEC(Delta, LZ4)) ENGINE = MergeTree ORDER BY id";

serverTests("Codec and comment changes", (it) => {
  it.effect("change in place without approval", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO t (id, s, v) VALUES (1, 'a', 0.5)");
      yield* project.addMigration(
        "change",
        [
          "ALTER TABLE t MODIFY COLUMN id CODEC(Delta, ZSTD(3))",
          "ALTER TABLE t MODIFY COLUMN v REMOVE CODEC",
          "ALTER TABLE t MODIFY COLUMN v COMMENT 'it''s' CODEC(Gorilla, LZ4)",
          "ALTER TABLE t MODIFY COLUMN s REMOVE COMMENT",
          "ALTER TABLE t COMMENT COLUMN n 'é, CODEC(LZ4)'",
          "ALTER TABLE t MODIFY COMMENT 'events'",
        ].join(";\n"),
      );
      expect((yield* project.exec(["migrate", "apply"])).applied).toHaveLength(
        6,
      );
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows("SELECT id, s, v, n FROM t")).toEqual([
        { id: 1, s: "a", v: 0.5, n: 2 },
      ]);
      expect(
        yield* project.rows(
          "SELECT count() AS n FROM system.mutations WHERE database = currentDatabase()",
        ),
      ).toEqual([{ n: 0 }]);
    }),
  );

  it.effect("generated changes apply without drift", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.file("schema/t.sql", table);
      yield* project.exec(["migrate", "generate", "initial"]);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO t (id, s, v) VALUES (1, 'a', 0.5)");
      yield* project.file(
        "schema/t.sql",
        "CREATE TABLE t (id UInt32 COMMENT 'key', r String CODEC(ZSTD(5)), v Float64, n UInt32 DEFAULT 1 + 1 CODEC(Delta, LZ4)) ENGINE = MergeTree ORDER BY id COMMENT 'events'",
      );
      const { sql } = yield* project.exec([
        "migrate",
        "generate",
        "change",
        "--rename",
        "t.s=r",
        "--allow-rewrite",
      ]);
      expect(sql).toEqual([
        "ALTER TABLE t MODIFY COLUMN n UInt32;",
        "ALTER TABLE t RENAME COLUMN s TO r;",
        "ALTER TABLE t COMMENT COLUMN id 'key';",
        "ALTER TABLE t MODIFY COLUMN r CODEC(ZSTD(5));",
        "ALTER TABLE t COMMENT COLUMN r '';",
        "ALTER TABLE t MODIFY COLUMN v REMOVE CODEC;",
        "ALTER TABLE t MODIFY COLUMN n CODEC(Delta(4), LZ4);",
        "ALTER TABLE t MODIFY COMMENT 'events';",
      ]);
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows("SELECT id, r, v, n FROM t")).toEqual([
        { id: 1, r: "a", v: 0.5, n: 2 },
      ]);
    }),
  );

  // The replacement has the intended definition, but not the original rows.
  it.effect("a lost reply is not resolved against a replaced table", () =>
    Effect.gen(function* () {
      const create = (codec = "", index = "") =>
        `CREATE TABLE t (id UInt32, n UInt32${codec}${index}) ENGINE = MergeTree ORDER BY id`;
      const cases = [
        ["MODIFY COLUMN n CODEC(ZSTD(3))", create(" CODEC(ZSTD(3))")],
        ["ADD INDEX i n TYPE minmax", create("", ", INDEX i n TYPE minmax")],
      ] as const;
      for (const [change, replacement] of cases) {
        const project = yield* emptyProject;
        yield* project.addMigration("initial", create());
        yield* project.exec(["migrate", "apply"]);
        yield* project.addMigration("change", "ALTER TABLE t " + change);
        yield* project.exec(["migrate", "apply"]);
        const [row] = yield* project.rows(
          `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '_change/migration.sql')`,
        );
        const { attempt } = row as { attempt: string };
        yield* project.command(
          `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
        );
        yield* project.command("RENAME TABLE t TO original");
        yield* project.command(replacement);
        yield* project.exec(
          ["migrate", "resolve", attempt],
          /Cannot prove the change on the original table/,
        );
        yield* project.command("DROP TABLE t SYNC");
        yield* project.command("RENAME TABLE original TO t");
        yield* project.exec(["migrate", "resolve", attempt]);
        expect((yield* project.exec(["migrate", "apply"])).applied).toEqual([]);
      }
    }),
  );

  it.effect("plan warns about an order that older servers reject", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      const change = "ALTER TABLE t MODIFY COLUMN v CODEC(LZ4) COMMENT 'v'";
      yield* project.addMigration("change", change);
      const plan = yield* project.exec(["migrate", "plan"]);
      const accepted = yield* Effect.isSuccess(project.command(change));
      const { warning } = plan.statements.at(-1);
      expect(warning).toContain("The codec covers only new and merged rows.");
      if (accepted) expect(warning).not.toContain("may reject");
      else
        expect(warning).toMatch(/needs a column's COMMENT before its CODEC\.$/);
    }),
  );
});
