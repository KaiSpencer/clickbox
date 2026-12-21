import { Effect, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { JournalName, targetIdentity } from "@clickbox/migrations/journal";
import { emptyProjectWith, serverTests, fixtureWith } from "./server.ts";

// The default clickbox.migrations journal, without any configuration.
const emptyProject = emptyProjectWith({ sharedJournal: true });
const fixture = fixtureWith({ sharedJournal: true });

serverTests("Migration CLI", (it) => {
  it.effect(
    "generates offline, rejects ambiguous renames and binds destructive approval to the reviewed SQL",
    () =>
      Effect.gen(function* () {
        const { ddl, exec, command, rows, fs } = yield* emptyProject;
        yield* exec(["migrate", "generate", "initial"]);
        yield* exec(["migrate", "apply"]);
        yield* ddl(", label String");
        const added = yield* exec(["migrate", "generate", "add_label"]);
        expect(added.sql).toEqual([
          "ALTER TABLE events ADD COLUMN label String;",
        ]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO events VALUES(1,'value')");
        yield* ddl(", title String");
        yield* exec(["migrate", "generate", "rename"], /Possible rename/);
        yield* exec([
          "migrate",
          "generate",
          "rename",
          "--rename",
          "events.label=title",
        ]);
        yield* exec(["migrate", "apply"]);
        expect(yield* rows("SELECT title FROM events")).toEqual([
          { title: "value" },
        ]);
        yield* ddl("");
        yield* exec(["migrate", "generate", "remove"], /stored values/);
        const removed = yield* exec([
          "migrate",
          "generate",
          "remove",
          "--allow-destructive",
        ]);
        const { confirmation } = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply"], /Destructive/);
        yield* fs.writeFileString(removed.path, "-- edited\n" + removed.sql[0]);
        yield* exec(
          ["migrate", "apply", "--confirm", confirmation],
          /Destructive/,
        );
        const fresh = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply", "--confirm", fresh.confirmation]);
        expect(yield* rows("SELECT * FROM events")).toEqual([{ id: 1 }]);
      }),
  );
  it.effect(
    "blocks drift, accepts an existing column and restores a later deviation without touching unrelated objects",
    () =>
      Effect.gen(function* () {
        const { command, exec, rows } = yield* fixture;
        yield* command("CREATE TABLE external_data (id UInt32) ENGINE=Memory");
        yield* command("ALTER TABLE events ADD COLUMN source String");
        yield* exec(["migrate", "apply"], /drift/);
        yield* exec(["schema", "diff"], /source/);
        const accept = yield* exec(["schema", "accept"]);
        yield* command("ALTER TABLE events ADD COLUMN second String");
        yield* exec(
          ["schema", "accept", "--confirm", accept.confirmation],
          /Stale approval/,
        );
        const multi = yield* exec(["schema", "accept"]);
        expect(multi.sql).toHaveLength(2);
        expect(
          yield* exec(["schema", "accept", "--confirm", multi.confirmation]),
        ).toMatchObject({
          guidance: expect.stringContaining("events"),
          path: expect.stringContaining("accept_drift"),
        });
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
        yield* command("ALTER TABLE events ADD COLUMN accidental UInt32");
        const restore = yield* exec(["schema", "restore"]);
        yield* exec(
          ["schema", "restore", "--confirm", restore.confirmation],
          /allow-destructive/,
        );
        yield* exec([
          "schema",
          "restore",
          "--allow-destructive",
          "--confirm",
          restore.confirmation,
        ]);
        expect((yield* exec(["schema", "diff"])).changes).toEqual([]);
        expect(yield* rows("EXISTS TABLE external_data")).toEqual([
          { result: 1 },
        ]);
      }),
  );
  it.effect(
    "development push rejects stale previews and leaves history untouched",
    () =>
      Effect.gen(function* () {
        const { exec, ddl } = yield* fixture;
        yield* ddl(", label String");
        const preview = yield* exec(["schema", "push"]);
        yield* ddl(", category String");
        yield* exec(
          ["schema", "push", "--confirm", preview.confirmation],
          /Stale/,
        );
        const fresh = yield* exec(["schema", "push"]);
        yield* exec(["schema", "push", "--confirm", fresh.confirmation]);
        expect((yield* exec(["migrate", "status"])).applied).toBe(1);
        yield* exec(["schema", "diff"], /category/);
      }),
  );
  it.effect(
    "invalidates a schema approval when an identical table replaces the original",
    () =>
      Effect.gen(function* () {
        const { exec, command, ddl } = yield* fixture;
        yield* ddl(", label String");
        const { confirmation } = yield* exec(["schema", "push"]);
        yield* command("CREATE TABLE replacement AS events");
        yield* command("EXCHANGE TABLES events AND replacement");
        yield* exec(
          ["schema", "push", "--confirm", confirmation],
          /Stale approval/,
        );
      }),
  );
  it.effect(
    "rebases only unpublished changes and generates forward reversals",
    () =>
      Effect.gen(function* () {
        const { exec, fs, dir, ddl, file, migration } = yield* fixture;
        const branch = "20200101000000_branch";
        yield* fs.makeDirectory(join(dir, "migrations", branch));
        yield* file(
          "migrations/" + branch + "/migration.sql",
          "ALTER TABLE events ADD COLUMN label String;",
        );
        yield* ddl(", label String");
        yield* exec(["migrate", "plan"], /History differs/);
        // A rebased migration takes the current second, which must follow the
        // latest published one.
        yield* Effect.sync(() =>
          new Date().toISOString().replace(/\D/g, ""),
        ).pipe(
          Effect.repeat({
            until: (now) => now.slice(0, 14) > migration.slice(0, 14),
            schedule: Schedule.spaced("50 millis"),
          }),
        );
        const preview = yield* exec(["migrate", "rebase", branch]);
        const moved = yield* exec([
          "migrate",
          "rebase",
          branch,
          "--confirm",
          preview.confirmation,
        ]);
        expect(moved.path.split("/").at(-1) > migration).toBe(true);
        yield* exec(["migrate", "apply"]);
        const reversal = yield* exec([
          "migrate",
          "revert",
          moved.path.split("/").at(-1),
          "--allow-destructive",
        ]);
        expect(reversal.sql).toEqual(["ALTER TABLE events DROP COLUMN label;"]);
        yield* exec(
          ["migrate", "rebase", migration],
          /History differs|trusted target/,
        );
      }),
  );
  it.effect(
    "recovers lost DDL acknowledgements only if the exact schema transition is visible",
    () =>
      Effect.gen(function* () {
        const { exec, rows, command } = yield* fixture;
        const [attempt] = (yield* rows(
          "SELECT toString(attempt) AS id FROM clickbox.migrations WHERE database_name=currentDatabase() LIMIT 1",
        )) as { id: string }[];
        yield* command(
          "ALTER TABLE clickbox.migrations DELETE WHERE attempt='" +
            attempt!.id +
            "' AND phase='succeeded' SETTINGS mutations_sync=1",
        );
        expect(yield* exec(["migrate", "status"])).toMatchObject({
          blocked: true,
          statements: [expect.objectContaining({ state: "blocked" })],
          attempt: attempt!.id,
        });
        yield* exec(["migrate", "apply"], /Unknown outcome/);
        yield* exec(["migrate", "resolve", "wrong"], /exact unresolved/);
        yield* command("ALTER TABLE events ADD COLUMN extra String");
        yield* exec(["migrate", "resolve", attempt!.id], /Cannot prove/);
        yield* command("ALTER TABLE events DROP COLUMN extra");
        yield* exec(["migrate", "resolve", attempt!.id]);
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
      }),
  );
  it.effect(
    "binds approvals to the replicated journal table and falls back to the server",
    () =>
      Effect.gen(function* () {
        const { db, rows, command } = yield* fixture;
        const value = (sql: string) =>
          rows(sql).pipe(Effect.map((r) => Object.values(r[0]!)[0]));
        const server = yield* value("SELECT toString(serverUUID())");
        const database = yield* value("SELECT currentDatabase()");
        const identity = (project?: string, journal = "clickbox.migrations") =>
          targetIdentity(project).pipe(
            Effect.provideService(JournalName, journal),
            Effect.provide(db),
          );
        expect(yield* identity(crypto.randomUUID())).toEqual({
          target: yield* value(
            "SELECT toString(uuid) FROM system.tables WHERE database='clickbox' AND name='migrations'",
          ),
          db: database,
        });
        expect(
          yield* identity(crypto.randomUUID(), "clickbox.absent_journal"),
        ).toEqual({ target: server, db: database });
        // Legacy projects keep their journal in the current database.
        expect((yield* identity()).target).toBe(server);
        yield* command(
          "CREATE TABLE _clickbox_migrations (path String) ENGINE=MergeTree ORDER BY path",
        );
        const legacy = yield* value(
          "SELECT toString(uuid) FROM system.tables WHERE database=currentDatabase() AND name='_clickbox_migrations'",
        );
        expect(legacy).not.toBe(server);
        expect(yield* identity()).toEqual({ target: legacy, db: database });
      }),
  );
  it.effect(
    "replays external contracts without taking ownership and detects later incompatibility",
    () =>
      Effect.gen(function* () {
        const { exec, command, file, rows } = yield* fixture;
        yield* command("CREATE TABLE upstream (id UInt32) ENGINE=Memory");
        yield* exec(["schema", "pull", "--external", "--table", "upstream"]);
        yield* file(
          "schema/view.sql",
          "CREATE MATERIALIZED VIEW feed TO events AS SELECT id FROM upstream",
        );
        const generated = yield* exec(["migrate", "generate", "feed"]);
        expect(generated.sql).toHaveLength(1);
        yield* exec(["migrate", "check"]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO upstream VALUES (5)");
        expect(yield* rows("SELECT id FROM events")).toEqual([{ id: 5 }]);
        yield* command("ALTER TABLE upstream ADD COLUMN label String");
        yield* exec(["migrate", "apply"], /External schema changed/);
        yield* exec(
          ["schema", "pull", "--external", "--table", "upstream"],
          /Confirm replacement/,
        );
        yield* file(
          "schema/upstream.sql",
          "CREATE TABLE upstream (id UInt32) ENGINE=Memory",
        );
        yield* exec(["migrate", "generate", "claim"], /external table/);
      }),
  );
});
