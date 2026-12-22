import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const table =
  "CREATE TABLE t (id UInt32, d Date, x UInt32 DEFAULT 7) ENGINE = MergeTree ORDER BY id";
const insert =
  "INSERT INTO t VALUES (1, '2020-01-01', 1), (2, '2099-01-01', 2)";
const rows = "SELECT id, x FROM t ORDER BY id";

serverTests("TTL changes", (it) => {
  it.effect("a TTL deletes expired rows only after approval", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(insert);
      for (const [name, change, expected] of [
        [
          "column",
          "MODIFY COLUMN x TTL d + INTERVAL 1 YEAR",
          [
            { id: 1, x: 7 },
            { id: 2, x: 2 },
          ],
        ],
        ["table", "MODIFY TTL d + INTERVAL 2 YEAR", [{ id: 2, x: 2 }]],
      ] as const) {
        yield* project.addMigration(name, "ALTER TABLE t " + change);
        const before = yield* project.rows(rows);
        yield* project.exec(["migrate", "apply"], /require current approval/);
        expect(yield* project.rows(rows)).toEqual(before);
        const plan = yield* project.exec(["migrate", "plan"]);
        expect(plan.statements.at(-1).warning).toMatch(/expired/);
        yield* project.exec([
          "migrate",
          "apply",
          "--confirm",
          plan.confirmation,
        ]);
        expect(yield* project.rows(rows)).toEqual(expected);
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      }
      yield* project.addMigration(
        "remove",
        "ALTER TABLE t REMOVE TTL;\nALTER TABLE t MODIFY COLUMN x REMOVE TTL;\nALTER TABLE t DROP COLUMN x",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("generated changes never apply a TTL that they replace", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const schema = (column: string, ttl: string) =>
        project.file(
          "schema/events.sql",
          `CREATE TABLE t (id UInt32, d Date, x UInt32 DEFAULT 7${column}) ENGINE = MergeTree ORDER BY id TTL ${ttl};`,
        );
      yield* schema("", "d + INTERVAL 1 YEAR");
      yield* project.exec(["migrate", "generate", "initial"]);
      yield* project.exec(["migrate", "apply"]);
      // Keep a row that has expired, without racing the background merges.
      yield* project.command("ALTER TABLE t REMOVE TTL");
      yield* project.command(insert);
      yield* project.command(
        "ALTER TABLE t MODIFY TTL d + INTERVAL 1 YEAR SETTINGS materialize_ttl_after_modify = 0",
      );
      yield* schema(" TTL d + INTERVAL 50 YEAR", "d + INTERVAL 50 YEAR");
      yield* project.exec([
        "migrate",
        "generate",
        "ttl",
        "--allow-destructive",
      ]);
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect(yield* project.rows(rows)).toEqual([
        { id: 1, x: 1 },
        { id: 2, x: 2 },
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a new table and a removal need no approval", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        table +
          ";\nALTER TABLE t MODIFY TTL d + INTERVAL 1 YEAR DELETE WHERE x = 1, d + INTERVAL 2 YEAR RECOMPRESS CODEC(ZSTD(3))",
      );
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration("remove", "ALTER TABLE t REMOVE TTL");
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a TTL change with a lost reply can be resolved", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("initial", table);
      yield* project.exec(["migrate", "apply"]);
      yield* project.addMigration(
        "ttl",
        "ALTER TABLE t MODIFY TTL d + INTERVAL 1 YEAR",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      const [row] = yield* project.rows(
        `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '_ttl/migration.sql')`,
      );
      const { attempt } = row as { attempt: string };
      yield* project.command(
        `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
      );
      yield* project.exec(["migrate", "apply"], /Unknown outcome/);
      yield* project.exec(["migrate", "resolve", attempt]);
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );
});
