import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { emptyProject, serverTests } from "./server.ts";

const tables = [
  "CREATE TABLE s (id UInt32, x UInt32) ENGINE = MergeTree ORDER BY id",
  "CREATE TABLE t (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id",
];
const counts = "id, count() AS n FROM s GROUP BY id";
const view = (schedule: string, query = counts) =>
  `CREATE MATERIALIZED VIEW v REFRESH ${schedule} APPEND TO t AS SELECT ${query}`;
const uuids =
  "SELECT name, toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name IN ('t', 'v') ORDER BY name";
const stored = "SELECT id, toUInt32(n) AS n FROM t ORDER BY id, n";

serverTests("Views that append on a schedule", (it) => {
  it.effect("follows a view from its creation to its removal", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      const schema = (next: readonly string[]) =>
        project.file("schema/all.sql", next.join(";\n"));
      const approve = Effect.gen(function* () {
        const plan = yield* project.exec(["migrate", "plan"]);
        yield* project.exec(["migrate", "apply"], /require current approval/);
        yield* project.exec([
          "migrate",
          "apply",
          "--confirm",
          plan.confirmation,
        ]);
        expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
        return plan.statements.at(-1);
      });
      const refresh = Effect.gen(function* () {
        yield* project.command("SYSTEM REFRESH VIEW v");
        yield* project.command("SYSTEM WAIT VIEW v");
      });
      yield* schema(tables);
      yield* project.exec(["migrate", "generate", "tables"]);
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO s VALUES (1, 10), (1, 20)");

      // Nothing runs before the first scheduled time, so no approval is needed.
      yield* schema([...tables, view("EVERY 1 YEAR")]);
      const { sql } = yield* project.exec(["migrate", "generate", "view"]);
      expect(sql).toHaveLength(1);
      expect(sql[0]).toContain("EMPTY AS SELECT");
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).backfill).toBeUndefined();
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      expect(yield* project.rows(stored)).toEqual([]);
      yield* refresh;
      expect(yield* project.rows(stored)).toEqual([{ id: 1, n: 2 }]);

      const before = yield* project.rows(uuids);
      yield* schema([
        ...tables,
        view(
          "EVERY 2 YEAR SETTINGS refresh_retries = 1",
          "id, sum(x) AS n FROM s GROUP BY id",
        ),
      ]);
      const changed = yield* project.exec([
        "migrate",
        "generate",
        "change",
        "--preserve-history",
      ]);
      expect(changed.sql).toEqual([
        "ALTER TABLE v MODIFY REFRESH EVERY 2 YEAR SETTINGS refresh_retries = 1 APPEND;",
        "ALTER TABLE v MODIFY QUERY SELECT id, sum(x) AS n FROM s GROUP BY id;",
      ]);
      expect((yield* approve).warning).toMatch(
        /^The next refresh uses the new query/,
      );
      expect(yield* project.rows(uuids)).toEqual(before);
      yield* refresh;
      expect(yield* project.rows(stored)).toEqual([
        { id: 1, n: 2 },
        { id: 1, n: 30 },
      ]);

      yield* project.command(
        "ALTER TABLE v MODIFY REFRESH EVERY 3 YEAR APPEND",
      );
      yield* project.exec(["schema", "diff"], /"change":"changed"/);
      yield* project.exec(["migrate", "plan"], /Managed schema drift/);
      yield* project.command(
        "ALTER TABLE v MODIFY REFRESH EVERY 2 YEAR SETTINGS refresh_retries = 1 APPEND",
      );

      yield* schema(tables);
      yield* project.exec([
        "migrate",
        "generate",
        "remove",
        "--drop-view",
        "v",
        "--allow-destructive",
      ]);
      expect((yield* approve).warning).toMatch(/^The view stops adding rows/);
      expect(yield* project.rows(stored)).toHaveLength(2);
    }),
  );

  it.effect("a view without EMPTY needs approval and runs at once", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration("tables", tables.join(";\n"));
      yield* project.exec(["migrate", "apply"]);
      yield* project.command("INSERT INTO s VALUES (1, 10)");
      // An insert into s does not run v, so this is no loop.
      yield* project.command(
        "CREATE MATERIALIZED VIEW back TO s AS SELECT id, 1 AS x FROM t WHERE id > 100",
      );
      yield* project.addMigration("view", view("EVERY 1 YEAR"));
      yield* project.exec(["migrate", "apply"], /require current approval/);
      const plan = yield* project.exec(["migrate", "plan"]);
      expect(plan.statements.at(-1).warning).toMatch(
        /^ClickHouse runs this query as soon as/,
      );
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      yield* project.command("SYSTEM WAIT VIEW v");
      expect(yield* project.rows(stored)).toEqual([{ id: 1, n: 1 }]);

      // The second statement has nothing to drop, and says so.
      yield* project.addMigration(
        "remove",
        "DROP VIEW IF EXISTS v; DROP VIEW IF EXISTS v",
      );
      const removal = yield* project.exec(["migrate", "plan"]);
      expect(
        removal.statements
          .slice(-2)
          .map((s: { warning: string }) => s.warning.split(".")[0]),
      ).toEqual(["The view stops adding rows to its table", "Nothing to drop"]);
      yield* project.exec([
        "migrate",
        "apply",
        "--confirm",
        removal.confirmation,
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("a lost reply to a new schedule is resolved", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [
          ...tables,
          view("EVERY 1 YEAR").replace(" AS SELECT", " EMPTY AS SELECT"),
          "CREATE MATERIALIZED VIEW after REFRESH EVERY 1 YEAR DEPENDS ON v APPEND TO t EMPTY AS SELECT id, 1 AS n FROM s",
        ].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "schedule",
        "ALTER TABLE v MODIFY REFRESH EVERY 2 YEAR APPEND",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      const [row] = yield* project.rows(
        `SELECT attempt FROM ${project.journal} WHERE database_name = currentDatabase() AND phase = 'succeeded' AND endsWith(path, '_schedule/migration.sql')`,
      );
      const { attempt } = row as { attempt: string };
      yield* project.command(
        `ALTER TABLE ${project.journal} DELETE WHERE attempt = '${attempt}' AND phase = 'succeeded' SETTINGS mutations_sync = 1`,
      );
      yield* project.exec(["migrate", "apply"], /Unknown outcome/);
      yield* project.exec(["migrate", "resolve", attempt]);
      expect((yield* project.exec(["migrate", "apply"])).applied).toEqual([]);
    }),
  );

  it.effect("restores a schedule, and accepts none that cannot run", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      yield* project.addMigration(
        "initial",
        [
          ...tables,
          view("EVERY 1 YEAR").replace(" AS SELECT", " EMPTY AS SELECT"),
        ].join(";\n"),
      );
      yield* project.exec(["migrate", "apply"]);
      yield* project.command(
        "ALTER TABLE v MODIFY REFRESH EVERY 1 YEAR DEPENDS ON gone APPEND",
      );
      yield* project.exec(
        ["schema", "accept"],
        /View v would never refresh, because it depends on gone/,
      );
      const flags = ["--preserve-history", "--allow-destructive"];
      const { confirmation, sql } = yield* project.exec([
        "schema",
        "restore",
        ...flags,
      ]);
      expect(sql.at(-1)).toContain("REFRESH EVERY 1 YEAR APPEND TO t");
      yield* project.exec([
        "schema",
        "restore",
        ...flags,
        "--confirm",
        confirmation,
      ]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );

  it.effect("adopts a view that ClickHouse already has", () =>
    Effect.gen(function* () {
      const project = yield* emptyProject;
      for (const sql of [...tables, view("EVERY 1 YEAR")])
        yield* project.command(sql);
      yield* project.command("SYSTEM WAIT VIEW v");
      for (const directory of [
        project.migrations,
        join(project.migrations, "..", "schema"),
      ])
        yield* project.fs.remove(directory, { recursive: true, force: true });
      yield* project.exec(["migrate", "adopt"]);
      expect(
        (yield* project.exec(["migrate", "adopt", "--apply"])).recorded,
      ).toBe(true);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
      yield* project.addMigration(
        "schedule",
        "ALTER TABLE v MODIFY REFRESH EVERY 2 YEAR APPEND",
      );
      const plan = yield* project.exec(["migrate", "plan"]);
      yield* project.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      expect((yield* project.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  );
});
