import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { journalDdl } from "@clickbox/migrations/journal";
import { clickboxJson } from "./fixtures.ts";
import { database, emptyProject, fixture, serverTests } from "./server.ts";
import { databaseName } from "./setup.ts";

// An operator takes a token from `migrate plan` and passes it to
// `migrate apply --confirm`. A token must only authorise the exact plan on the
// exact target it was taken from.
const stale =
  /Destructive or sensitive changes require current approval\. Review migrate plan/;
const notCurrent =
  /This token is not for the current plan\. Review migrate plan/;
const dropLabel = "ALTER TABLE events DROP COLUMN label";

// Run the CLI the way exec does, against any URL and migrations directory.
const cliAt =
  (cwd: string, migrations: string, url: string) =>
  (args: string[], failure?: RegExp) =>
    clickboxJson([...args, migrations], url, failure, cwd);

type Rows = (sql: string) => Effect.Effect<readonly unknown[], unknown>;
type Command = (sql: string) => Effect.Effect<void, unknown>;

const tableUuid = (rows: Rows, table: string) => {
  const [db, name] = table.includes(".")
    ? table.split(".")
    : [undefined, table];
  return rows(
    "SELECT toString(uuid) AS uuid FROM system.tables WHERE database=" +
      (db ? "'" + db + "'" : "currentDatabase()") +
      " AND name='" +
      name +
      "'",
  ).pipe(Effect.map((r) => (r as { uuid: string }[]).map((x) => x.uuid)));
};

const hasLabel = (rows: Rows) =>
  rows(
    "SELECT name FROM system.columns WHERE database=currentDatabase() AND table='events' AND name='label'",
  ).pipe(Effect.map((r) => r.length === 1));

// Replace a table with an identical copy: same name, definition and rows, but
// a new table UUID.
const replaceWithCopy = Effect.fn("Approval.replaceWithCopy")(function* (
  command: Command,
  rows: Rows,
  table: string,
) {
  const [before] = yield* tableUuid(rows, table);
  const count = (name: string) =>
    rows("SELECT toUInt64(count()) AS n FROM " + name).pipe(
      Effect.map((r) => (r as { n: string }[])[0]!.n),
    );
  const rowsBefore = yield* count(table);
  const copy = table + "_copy";
  yield* command("CREATE TABLE " + copy + " AS " + table);
  yield* command("INSERT INTO " + copy + " SELECT * FROM " + table);
  yield* command("EXCHANGE TABLES " + table + " AND " + copy);
  yield* command("DROP TABLE " + copy + " SYNC");
  const [after] = yield* tableUuid(rows, table);
  expect(after).toBeDefined();
  expect(after).not.toBe(before);
  expect(yield* count(table)).toBe(rowsBefore);
});

// A project with events(id, label) applied and a pending DROP COLUMN label.
const labelled = Effect.fn("Approval.labelled")(function* () {
  const project = yield* fixture;
  yield* project.addMigration(
    "add_label",
    "ALTER TABLE events ADD COLUMN label String",
  );
  expect((yield* project.exec(["migrate", "apply"])).applied).toHaveLength(1);
  yield* project.command("INSERT INTO events VALUES (1, 'kept')");
  return project;
});
const planDrop = Effect.fn("Approval.planDrop")(function* (
  project: Effect.Success<ReturnType<typeof labelled>>,
) {
  const name = yield* project.addMigration("drop_label", dropLabel);
  const plan = yield* project.exec(["migrate", "plan"]);
  expect(plan.pending).toBe(1);
  expect(plan.confirmation).toMatch(/^[0-9a-f]{20}$/);
  expect(plan.token).toBe(plan.confirmation);
  // Without a token nothing destructive runs.
  yield* project.exec(["migrate", "apply"], stale);
  return {
    token: plan.confirmation as string,
    path: join(project.migrations, name, "migration.sql"),
  };
});
const pendingDrop = Effect.fn("Approval.pendingDrop")(function* () {
  const project = yield* labelled();
  return { ...project, ...(yield* planDrop(project)) };
});

serverTests("Approval tokens through the CLI", (it) => {
  it.effect(
    "stay identical across plans and unrelated objects on the server",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows, token } = yield* pendingDrop();
        const plan = () =>
          exec(["migrate", "plan"]).pipe(Effect.map((p) => p.confirmation));
        expect(yield* plan()).toBe(token);
        expect(yield* plan()).toBe(token);
        // Another database with its own tables.
        const other = databaseName();
        yield* command("CREATE DATABASE " + other);
        yield* command(
          "CREATE TABLE " +
            other +
            ".events (id UInt32, label String) ENGINE=MergeTree ORDER BY id",
        );
        expect(yield* plan()).toBe(token);
        yield* command("DROP DATABASE " + other + " SYNC");
        expect(yield* plan()).toBe(token);
        // An unmanaged table in the target database is outside the plan.
        yield* command(
          "CREATE TABLE scratch (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        expect(yield* plan()).toBe(token);
        yield* command("DROP TABLE scratch SYNC");
        expect(yield* plan()).toBe(token);
        expect(
          (yield* exec(["migrate", "apply", "--confirm", token])).applied,
        ).toHaveLength(1);
        expect(yield* hasLabel(rows)).toBe(false);
      }),
  );

  it.effect("go stale when the pending migration's SQL is edited", () =>
    Effect.gen(function* () {
      const { exec, fs, rows, token, path } = yield* pendingDrop();
      yield* fs.writeFileString(
        path,
        "-- reviewed again\n" + dropLabel + ";\n",
      );
      yield* exec(["migrate", "apply", "--confirm", token], stale);
      expect(yield* hasLabel(rows)).toBe(true);
      expect((yield* exec(["migrate", "plan"])).confirmation).not.toBe(token);
    }),
  );

  it.effect(
    "go stale when the journal table is replaced by an identical copy",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows, token, journal } = yield* pendingDrop();
        yield* replaceWithCopy(command, rows, journal);
        // The copied history still reports the same pending step.
        const fresh = yield* exec(["migrate", "plan"]);
        expect(fresh.pending).toBe(1);
        yield* exec(["migrate", "apply", "--confirm", token], stale);
        expect(yield* hasLabel(rows)).toBe(true);
        expect(fresh.confirmation).not.toBe(token);
      }),
  );

  it.effect(
    "go stale when a managed table is recreated with the same definition",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows, token } = yield* pendingDrop();
        yield* replaceWithCopy(command, rows, "events");
        yield* exec(["schema", "diff"], /replaced/);
        yield* exec(
          ["migrate", "apply", "--confirm", token],
          /Managed schema drift/,
        );
        expect(yield* hasLabel(rows)).toBe(true);
        expect(yield* rows("SELECT id, label FROM events")).toEqual([
          { id: 1, label: "kept" },
        ]);
        yield* exec(["migrate", "plan"], /Managed schema drift/);
      }),
  );

  it.effect("do not apply to another database with the same migrations", () =>
    Effect.gen(function* () {
      const project = yield* labelled();
      const second = yield* database;
      const secondCli = cliAt(project.dir, project.migrations, second.url);
      const secondRows = (sql: string) =>
        Effect.flatMap(Database, (d) => d.rows(sql)).pipe(
          Effect.provide(second.db),
        );
      expect((yield* secondCli(["migrate", "apply"])).applied).toHaveLength(2);
      const { token } = yield* planDrop(project);
      const there = yield* secondCli(["migrate", "plan"]);
      expect(there.pending).toBe(1);
      expect(there.confirmation).not.toBe(token);
      yield* secondCli(["migrate", "apply", "--confirm", token], stale);
      expect(yield* hasLabel(secondRows)).toBe(true);
      expect(yield* hasLabel(project.rows)).toBe(true);
    }),
  );

  it.effect("do not apply for another project on the same database", () =>
    Effect.gen(function* () {
      const project = yield* pendingDrop();
      const { fs, dir, migrations, journal, command, rows, token } = project;
      const ownId = JSON.parse(
        yield* fs.readFileString(join(migrations, ".clickbox.json")),
      ).id as string;
      const otherId = crypto.randomUUID();
      const other = yield* fs.makeTempDirectoryScoped();
      const otherMigrations = join(other, "migrations");
      yield* fs.copy(migrations, otherMigrations);
      yield* fs.copy(
        join(dir, "clickbox.config.ts"),
        join(other, "clickbox.config.ts"),
      );
      yield* fs.writeFileString(
        join(otherMigrations, ".clickbox.json"),
        JSON.stringify({ id: otherId }) + "\n",
      );
      // The other project recorded the same history on this database.
      const columns =
        "database_name, path, digest, attempt, phase, recorded_at, checksum_version, duration_ms";
      yield* command(
        "INSERT INTO " +
          journal +
          " (project, " +
          columns +
          ") SELECT toUUID('" +
          otherId +
          "'), " +
          columns +
          " FROM " +
          journal +
          " WHERE project = toUUID('" +
          ownId +
          "') AND database_name = currentDatabase()",
      );
      const otherCli = cliAt(other, otherMigrations, project.url);
      const theirs = yield* otherCli(["migrate", "plan"]);
      expect(theirs.pending).toBe(1);
      expect(theirs.confirmation).not.toBe(token);
      yield* otherCli(["migrate", "apply", "--confirm", token], stale);
      expect(yield* hasLabel(rows)).toBe(true);
    }),
  );

  it.effect(
    "apply the destructive change once and refuse to reuse the token",
    () =>
      Effect.gen(function* () {
        const { exec, rows, token, journal } = yield* pendingDrop();
        const { applied } = yield* exec([
          "migrate",
          "apply",
          "--confirm",
          token,
        ]);
        expect(applied).toHaveLength(1);
        const succeeded = rows(
          "SELECT toUInt32(count()) AS n FROM " +
            journal +
            " WHERE database_name = currentDatabase() AND phase = 'succeeded' AND path = '" +
            applied[0] +
            "'",
        );
        expect(yield* succeeded).toEqual([{ n: 1 }]);
        expect(yield* hasLabel(rows)).toBe(false);
        // An empty plan needs no approval, so a leftover token is rejected.
        yield* exec(
          ["migrate", "apply", "--confirm", token],
          /No approval required\. Remove --confirm/,
        );
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
        expect(yield* succeeded).toEqual([{ n: 1 }]);
        expect(yield* rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
      }),
  );

  // Before the journal exists the target falls back to serverUUID().
  const firstApply = Effect.fn("Approval.firstApply")(function* () {
    const project = yield* emptyProject;
    yield* project.addMigration(
      "initial",
      "CREATE TABLE events (id UInt32, label String) ENGINE=MergeTree ORDER BY id",
    );
    yield* project.addMigration("drop_label", dropLabel);
    expect(yield* tableUuid(project.rows, project.journal)).toEqual([]);
    const plan = yield* project.exec(["migrate", "plan"]);
    expect(plan.pending).toBe(2);
    expect(plan.confirmation).toMatch(/^[0-9a-f]{20}$/);
    expect((yield* project.exec(["migrate", "plan"])).confirmation).toBe(
      plan.confirmation,
    );
    return { ...project, token: plan.confirmation as string };
  });

  it.effect("authorise a first apply before the journal exists", () =>
    Effect.gen(function* () {
      const { exec, rows, journal, token } = yield* firstApply();
      expect(
        (yield* exec(["migrate", "apply", "--confirm", token])).applied,
      ).toHaveLength(2);
      expect(yield* tableUuid(rows, journal)).toHaveLength(1);
      expect(yield* hasLabel(rows)).toBe(false);
      const after = yield* exec(["migrate", "plan"]);
      expect(after.pending).toBe(0);
      expect(after.confirmation).toBeUndefined();
    }),
  );

  it.effect(
    "go stale when the journal is created after a first-apply token",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows, journal, token } = yield* firstApply();
        // Another writer creates the journal between plan and apply.
        yield* command(journalDdl(journal, "project"));
        yield* exec(["migrate", "apply", "--confirm", token], stale);
        expect(yield* tableUuid(rows, "events")).toEqual([]);
        const fresh = yield* exec(["migrate", "plan"]);
        expect(fresh.confirmation).not.toBe(token);
        expect(
          (yield* exec(["migrate", "apply", "--confirm", fresh.confirmation]))
            .applied,
        ).toHaveLength(2);
      }),
  );

  it.effect(
    "bind legacy projects to the _clickbox_migrations table in the target database",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const migrations = join(dir, "migrations");
        const { url, db } = yield* database;
        const rows = (sql: string) =>
          Effect.flatMap(Database, (d) => d.rows(sql)).pipe(Effect.provide(db));
        const command = (sql: string) =>
          Effect.flatMap(Database, (d) => d.command(sql)).pipe(
            Effect.provide(db),
          );
        const legacy = cliAt(dir, migrations, url);
        const step = (directory: string, file: string, sql: string) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(join(migrations, directory), {
              recursive: true,
            });
            yield* fs.writeFileString(
              join(migrations, directory, file),
              sql + ";\n",
            );
          });
        yield* step(
          "20261201000000_initial",
          "001_create_events.sql",
          "CREATE TABLE events (id UInt32, label String) ENGINE=MergeTree ORDER BY id",
        );
        expect((yield* legacy(["migrate", "apply"])).applied).toHaveLength(1);
        expect(yield* fs.exists(join(migrations, ".clickbox.json"))).toBe(
          false,
        );
        expect(yield* tableUuid(rows, "_clickbox_migrations")).toHaveLength(1);
        yield* step(
          "20261201000100_drop_label",
          "001_drop_label.sql",
          dropLabel,
        );
        const { confirmation: token } = yield* legacy(["migrate", "plan"]);
        expect(token).toMatch(/^[0-9a-f]{20}$/);
        expect((yield* legacy(["migrate", "plan"])).confirmation).toBe(token);
        yield* replaceWithCopy(command, rows, "_clickbox_migrations");
        yield* legacy(["migrate", "apply", "--confirm", token], stale);
        expect(yield* hasLabel(rows)).toBe(true);
        const fresh = yield* legacy(["migrate", "plan"]);
        expect(fresh.confirmation).not.toBe(token);
        expect(
          (yield* legacy(["migrate", "apply", "--confirm", fresh.confirmation]))
            .applied,
        ).toHaveLength(1);
        expect(yield* hasLabel(rows)).toBe(false);
      }),
  );

  it.effect("legacy projects replay a change before it runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const migrations = join(dir, "migrations");
      const { url } = yield* database;
      const legacy = cliAt(dir, migrations, url);
      const step = (name: string, sql: string, file = "001_step.sql") =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(join(migrations, name), { recursive: true });
          yield* fs.writeFileString(join(migrations, name, file), sql + ";\n");
        });
      yield* step(
        "20261201000000_initial",
        "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      yield* legacy(["migrate", "apply"]);
      yield* step(
        "20261201000100_reset",
        "ALTER TABLE t RESET SETTING missing_foo",
      );
      yield* legacy(["migrate", "apply"], /unknown setting missing_foo/);
      yield* step(
        "20261201000100_reset",
        "ALTER TABLE t MODIFY COLUMN id CODEC(NOPE)",
      );
      yield* legacy(["migrate", "apply"], /unknown codec NOPE/);
      // No attempt was recorded, so the migration can be corrected.
      yield* step(
        "20261201000100_reset",
        "ALTER TABLE t RESET SETTING ttl_only_drop_parts",
      );
      expect((yield* legacy(["migrate", "apply"])).applied).toHaveLength(1);
      // The pattern matches no column until the next migration.
      yield* step(
        "20261201000200_view",
        "CREATE VIEW v AS SELECT count() AS n, COLUMNS('^extra') FROM t",
      );
      yield* legacy(["migrate", "apply"]);
      const extra = "ALTER TABLE t ADD COLUMN extra UInt8";
      yield* step("20261201000300_extra", extra);
      for (const command of ["plan", "apply"])
        yield* legacy(
          ["migrate", command],
          /View v cannot be read after this migration/,
        );
      yield* step(
        "20261201000300_extra",
        "CREATE OR REPLACE VIEW v AS SELECT count() AS n FROM t",
        "002_view.sql",
      );
      const { confirmation } = yield* legacy(["migrate", "plan"]);
      expect(
        (yield* legacy(["migrate", "apply", "--confirm", confirmation]))
          .applied,
      ).toHaveLength(2);
    }),
  );

  it.effect("legacy projects keep the rows of a table they do not manage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const migrations = join(dir, "migrations");
      const { url, db } = yield* database;
      const rows = (sql: string) =>
        Effect.flatMap(Database, (d) => d.rows(sql)).pipe(Effect.provide(db));
      const command = (sql: string) =>
        Effect.flatMap(Database, (d) => d.command(sql)).pipe(
          Effect.provide(db),
        );
      const legacy = cliAt(dir, migrations, url);
      const step = (name: string, sql: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(join(migrations, name), { recursive: true });
          yield* fs.writeFileString(
            join(migrations, name, "001_step.sql"),
            sql + ";\n",
          );
        });
      // Changing any setting of this table deletes a row beyond its limit.
      const memory = Effect.gen(function* () {
        yield* command("CREATE TABLE t (id UInt32) ENGINE = Memory");
        for (const id of [1, 2, 3])
          yield* command(`INSERT INTO t VALUES (${id})`);
      });
      const count = rows("SELECT toUInt32(count()) AS n FROM t");
      const change = "ALTER TABLE t MODIFY SETTING max_rows_to_keep = 2";
      yield* memory;
      yield* step("20261201000000_change", change);
      yield* legacy(["migrate", "apply"], /No table t exists at this point/);
      expect(yield* count).toEqual([{ n: 3 }]);
      // The same when the history created a table with another engine.
      yield* command("DROP TABLE t");
      yield* fs.remove(join(migrations, "20261201000000_change"), {
        recursive: true,
      });
      yield* step(
        "20261201000000_initial",
        "CREATE TABLE t (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      yield* legacy(["migrate", "apply"]);
      yield* command("DROP TABLE t");
      yield* memory;
      yield* step(
        "20261201000100_change",
        "ALTER TABLE t MODIFY SETTING ttl_only_drop_parts = 1",
      );
      yield* legacy(["migrate", "apply"], /Managed schema drift/);
      yield* fs.writeFileString(
        join(migrations, "20261201000100_change", "001_step.sql"),
        "ALTER TABLE t RESET SETTING ttl_only_drop_parts;\n",
      );
      yield* legacy(["migrate", "apply"], /Managed schema drift/);
      expect(yield* count).toEqual([{ n: 3 }]);
    }),
  );
});

// A plan that needs no approval also has a token. Passing it is optional, and
// limits `migrate apply` to that plan.
serverTests("Tokens for plans that need no approval", (it) => {
  const addNote = "ALTER TABLE events ADD COLUMN note String";
  const pendingNote = Effect.fn("Approval.pendingNote")(function* () {
    const project = yield* labelled();
    const name = yield* project.addMigration("add_note", addNote);
    const plan = yield* project.exec(["migrate", "plan"]);
    expect(plan.pending).toBe(1);
    expect(plan.token).toMatch(/^[0-9a-f]{20}$/);
    // Scripts pass --confirm when this field is present.
    expect(plan).not.toHaveProperty("confirmation");
    return {
      ...project,
      token: plan.token as string,
      path: join(project.migrations, name, "migration.sql"),
      hasNote: project
        .rows(
          "SELECT name FROM system.columns WHERE database=currentDatabase() AND table='events' AND name='note'",
        )
        .pipe(Effect.map((r) => r.length === 1)),
    };
  });

  it.effect("are optional", () =>
    Effect.gen(function* () {
      const { exec, hasNote } = yield* pendingNote();
      expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(1);
      expect(yield* hasNote).toBe(true);
      const after = yield* exec(["migrate", "plan"]);
      expect(after.pending).toBe(0);
      expect(after).not.toHaveProperty("token");
    }),
  );

  it.effect("apply the plan once", () =>
    Effect.gen(function* () {
      const { exec, token, hasNote } = yield* pendingNote();
      expect((yield* exec(["migrate", "plan"])).token).toBe(token);
      expect(yield* exec(["migrate", "status"])).not.toHaveProperty("token");
      expect(
        (yield* exec(["migrate", "apply", "--confirm", token])).applied,
      ).toHaveLength(1);
      expect(yield* hasNote).toBe(true);
      yield* exec(
        ["migrate", "apply", "--confirm", token],
        /No approval required\. Remove --confirm/,
      );
    }),
  );

  it.effect("refuse a wrong or empty token", () =>
    Effect.gen(function* () {
      const { exec, hasNote } = yield* pendingNote();
      yield* exec(
        ["migrate", "apply", "--confirm", "0".repeat(20)],
        notCurrent,
      );
      // A CI variable that was never set.
      yield* exec(["migrate", "apply", "--confirm", ""], notCurrent);
      expect(yield* hasNote).toBe(false);
    }),
  );

  it.effect("go stale when the SQL is edited or a migration is added", () =>
    Effect.gen(function* () {
      const project = yield* pendingNote();
      const { exec, fs, token, path, hasNote } = project;
      yield* fs.writeFileString(path, addNote + " DEFAULT 'x';\n");
      yield* exec(["migrate", "apply", "--confirm", token], notCurrent);
      yield* fs.writeFileString(path, addNote + ";\n");
      expect((yield* exec(["migrate", "plan"])).token).toBe(token);
      yield* project.addMigration(
        "more",
        "CREATE TABLE more (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* exec(["migrate", "apply", "--confirm", token], notCurrent);
      // Nor does it approve a destructive change that joined the plan.
      yield* project.addMigration("drop_label", dropLabel);
      yield* exec(["migrate", "apply", "--confirm", token], stale);
      expect(yield* hasNote).toBe(false);
    }),
  );

  it.effect("go stale when the journal or a managed table is replaced", () =>
    Effect.gen(function* () {
      const { exec, command, rows, journal, token, hasNote } =
        yield* pendingNote();
      yield* replaceWithCopy(command, rows, journal);
      yield* exec(["migrate", "apply", "--confirm", token], notCurrent);
      const { token: fresh } = yield* exec(["migrate", "plan"]);
      yield* replaceWithCopy(command, rows, "events");
      yield* exec(
        ["migrate", "apply", "--confirm", fresh],
        /Managed schema drift/,
      );
      expect(yield* hasNote).toBe(false);
    }),
  );

  it.effect("work for a first apply before the journal exists", () =>
    Effect.gen(function* () {
      const { exec, addMigration, rows, journal } = yield* emptyProject;
      yield* addMigration(
        "initial",
        "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      const plan = yield* exec(["migrate", "plan"]);
      expect(plan).not.toHaveProperty("confirmation");
      expect(yield* tableUuid(rows, journal)).toEqual([]);
      expect(
        (yield* exec(["migrate", "apply", "--confirm", plan.token])).applied,
      ).toHaveLength(1);
    }),
  );

  it.effect("work for legacy projects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const migrations = join(dir, "migrations");
      const { url, db } = yield* database;
      const rows = (sql: string) =>
        Effect.flatMap(Database, (d) => d.rows(sql)).pipe(Effect.provide(db));
      const command = (sql: string) =>
        Effect.flatMap(Database, (d) => d.command(sql)).pipe(
          Effect.provide(db),
        );
      const legacy = cliAt(dir, migrations, url);
      const create = (name: string, table: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(join(migrations, name), { recursive: true });
          yield* fs.writeFileString(
            join(migrations, name, "001_step.sql"),
            "CREATE TABLE " +
              table +
              " (id UInt32) ENGINE = MergeTree ORDER BY id;\n",
          );
        });
      yield* create("20261201000000_initial", "events");
      expect((yield* legacy(["migrate", "apply"])).applied).toHaveLength(1);
      yield* create("20261201000100_more", "more");
      const plan = yield* legacy(["migrate", "plan"]);
      expect(plan.token).toMatch(/^[0-9a-f]{20}$/);
      expect(plan).not.toHaveProperty("confirmation");
      yield* replaceWithCopy(command, rows, "events");
      yield* legacy(["migrate", "apply", "--confirm", plan.token], notCurrent);
      const { token } = yield* legacy(["migrate", "plan"]);
      expect(
        (yield* legacy(["migrate", "apply", "--confirm", token])).applied,
      ).toHaveLength(1);
      // A legacy project can insert into a table that no migration created.
      yield* command(
        "CREATE TABLE outside (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      const insert = join(migrations, "20261201000200_seed");
      yield* fs.makeDirectory(insert);
      yield* fs.writeFileString(
        join(insert, "001_step.sql"),
        "INSERT INTO outside (id) VALUES (1);\n",
      );
      const seed = yield* legacy(["migrate", "plan"]);
      expect(seed).not.toHaveProperty("confirmation");
      yield* replaceWithCopy(command, rows, "outside");
      yield* legacy(["migrate", "apply", "--confirm", seed.token], notCurrent);
      expect(yield* rows("SELECT id FROM outside")).toEqual([]);
      // Nor is there a drift check, so a changed definition matters as well.
      const { token: before } = yield* legacy(["migrate", "plan"]);
      yield* command("ALTER TABLE outside ADD COLUMN n UInt8 DEFAULT 1");
      yield* legacy(["migrate", "apply", "--confirm", before], notCurrent);
      expect(yield* rows("SELECT id FROM outside")).toEqual([]);
      // So does a byte that is not UTF-8, which text cannot show.
      const value = (byte: string) =>
        command(`ALTER TABLE outside MODIFY COLUMN n DEFAULT '\\x${byte}'`);
      yield* command("ALTER TABLE outside MODIFY COLUMN n String");
      yield* value("FF");
      const { token: bytes } = yield* legacy(["migrate", "plan"]);
      yield* value("FE");
      yield* legacy(["migrate", "apply", "--confirm", bytes], notCurrent);
      const again = yield* legacy(["migrate", "plan"]);
      yield* legacy(["migrate", "apply", "--confirm", again.token]);
      expect(yield* rows("SELECT id FROM outside")).toEqual([{ id: 1 }]);
    }),
  );
});
