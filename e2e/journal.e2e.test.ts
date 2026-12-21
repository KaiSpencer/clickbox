import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { journalColumns, MigrationJournal } from "@clickbox/migrations/journal";
import { cli, run } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import {
  baseUrl,
  connect,
  createUsers,
  fixtureUsers,
  fixtureWith,
  role,
  serverTests,
} from "./server.ts";
import { layouts } from "./journals/layouts.ts";
import {
  columns,
  journalEvents,
  journalProject,
  tables,
} from "./journals/project.ts";

// The shared clickbox.migrations table may predate the current layout. Assert
// the journal columns only on a journal this test creates.
serverTests("Migration journal", (it) => {
  it.effect("records timing and identity on a journal Clickbox creates", () =>
    Effect.gen(function* () {
      // Use the server clock, which also fills recorded_at.
      const admin = yield* connect(baseUrl());
      const serverNow = Effect.tryPromise(async () => {
        const result = await admin.query({
          query: "SELECT toUnixTimestamp64Milli(now64(3)) AS ms",
          format: "JSONEachRow",
        });
        const [row] = await result.json<{ ms: number | string }>();
        return Number(row!.ms);
      });
      const started = yield* serverNow;
      const { url, dir, exec, fs, rows, journal } = yield* fixtureWith({
        privateJournal: true,
      });
      expect(journal).toMatch(/^clickbox\.j_[0-9a-f]{32}$/);
      const { path } = yield* exec(["migrate", "create", "insert_row"]);
      yield* fs.writeFileString(path, "INSERT INTO events VALUES (1)");
      if (fixtureUsers) {
        const restricted = new URL(url);
        restricted.username = "cb_deployer";
        yield* run(
          ["node", cli, "migrate", "apply", join(dir, "migrations"), "--json"],
          restricted.href,
          /Grant the required permission/,
          dir,
        );
      }
      expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(1);
      expect(yield* rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
      const finished = yield* serverNow;
      const events = (yield* rows(
        "SELECT phase, duration_ms IS NULL AS no_duration, query_id = attempt AS same_id, checksum_version, toUnixTimestamp64Milli(recorded_at) AS recorded FROM " +
          journal +
          " WHERE database_name=currentDatabase() ORDER BY recorded_at",
      )) as ReadonlyArray<{
        phase: string;
        no_duration: number;
        same_id: number;
        checksum_version: number;
        recorded: number | string;
      }>;
      // The fixture's initial migration and the CLI apply each record a pair.
      const count = (phase: string) =>
        events.filter((event) => event.phase === phase).length;
      expect(count("succeeded")).toBe(2);
      expect(count("failed")).toBe(fixtureUsers ? 1 : 0);
      expect(count("started")).toBe(fixtureUsers ? 3 : 2);
      for (const event of events) {
        const terminal = event.phase !== "started";
        expect(event).toMatchObject({
          no_duration: terminal ? 0 : 1,
          same_id: 1,
          checksum_version: 1,
        });
        const recorded = Number(event.recorded);
        expect(recorded).toBeGreaterThanOrEqual(started);
        expect(recorded).toBeLessThanOrEqual(finished);
      }
    }),
  );
});

serverTests("Concurrent journal writes", (it) => {
  it.effect(
    "history reads survive continuous appends from other projects",
    () =>
      Effect.gen(function* () {
        const { db, journal, command, rows } = yield* fixtureWith({
          privateJournal: true,
        });
        const count = Effect.map(
          rows("SELECT toUInt32(count()) AS n FROM " + journal),
          (result) => (result as ReadonlyArray<{ n: number }>)[0]!.n,
        );
        const before = yield* count;
        const append = command(
          "INSERT INTO " +
            journal +
            " (project, path, digest, attempt, phase) VALUES (generateUUIDv4(), 'other', '', '', 'started')",
        );
        for (let writer = 0; writer < 4; writer++)
          yield* Effect.forkScoped(Effect.forever(append));
        const read = Effect.flatMap(MigrationJournal, (j) => j.read).pipe(
          Effect.provide(MigrationJournal.clickhouse(crypto.randomUUID())),
          Effect.provide(db),
        );
        for (let i = 0; i < 40; i++) expect(yield* read).toEqual([]);
        // The writers must have raced the reads for this to prove anything.
        expect(yield* count).toBeGreaterThan(before + 10);
      }),
  );
});

serverTests("Legacy and older journals", (it) => {
  it.effect(
    "records timing and identity on a legacy journal Clickbox creates",
    () =>
      Effect.gen(function* () {
        const project = yield* journalProject({ kind: "legacy" });
        const { operator, journal, name, ok, fails } = project;
        yield* project.migration(
          "create_events",
          "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* ok(["migrate", "apply"]);
        expect(yield* columns(operator, journal)).toEqual(
          journalColumns.legacy.map(
            ([column, type]) =>
              column + " " + type.replace(/ (DEFAULT|ALIAS) .*/, ""),
          ),
        );
        yield* project.migration("seed", "INSERT INTO events VALUES (1)");
        if (createUsers) {
          const deployer = yield* role(project.url, [
            "SELECT ON " + name + ".*",
            "INSERT, CREATE TABLE ON " + journal,
          ]);
          yield* fails(
            ["migrate", "apply"],
            /Grant the required permission.*Missing grant INSERT\b.* ON \w+\.events/,
            deployer.url,
          );
        }
        expect((yield* ok(["migrate", "apply"])).applied).toHaveLength(1);
        const events = yield* journalEvents(project);
        const phases = events.map((event) => event.phase).sort();
        expect(phases).toEqual(
          [
            ...(createUsers ? ["failed", "started"] : []),
            "started",
            "started",
            "succeeded",
            "succeeded",
          ].sort(),
        );
        for (const event of events)
          expect(event).toMatchObject({
            duration:
              event.phase === "started" ? null : expect.stringMatching(/^\d+$/),
            query_id: event.attempt,
            checksum_version: 1,
          });
      }),
  );

  // The statement docs/migrations.md gives operators for an older journal.
  const addTiming = (table: string) =>
    "ALTER TABLE " +
    table +
    " ADD COLUMN IF NOT EXISTS duration_ms Nullable(UInt64)";
  for (const older of layouts.filter((l) => !l.timing))
    it.effect(
      "records durations after an operator adds the column to a " +
        older.name +
        " journal",
      () =>
        Effect.gen(function* () {
          // Reject unknown JSONEachRow fields, so a premature duration fails.
          const project = yield* journalProject({
            kind: older.kind,
            settings: { input_format_skip_unknown_fields: "0" },
          });
          const { operator, journal, ok } = project;
          if (older.kind === "project")
            yield* operator.command("CREATE DATABASE IF NOT EXISTS clickbox");
          yield* operator.command(older.create(journal));
          yield* project.migration(
            "create_events",
            "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          yield* ok(["migrate", "apply"]);
          const before = yield* columns(operator, journal);
          yield* operator.command(addTiming(journal));
          expect(yield* columns(operator, journal)).toEqual([
            ...before,
            "duration_ms Nullable(UInt64)",
          ]);
          yield* project.migration("seed", "INSERT INTO events VALUES (1)");
          expect((yield* ok(["migrate", "apply"])).applied).toHaveLength(1);
          expect(yield* ok(["migrate", "apply"])).toEqual({ applied: [] });
          expect(yield* ok(["migrate", "status"])).toMatchObject({
            applied: 2,
            pending: 0,
          });
          const events = yield* journalEvents(project);
          const timed = (path: string, phase: string) =>
            events
              .filter((e) => e.path.startsWith(path) && e.phase === phase)
              .map((e) => e.duration !== null);
          expect(timed("20260101000000_", "started")).toEqual([false]);
          expect(timed("20260101000000_", "succeeded")).toEqual([false]);
          expect(timed("20260101000001_", "started")).toEqual([false]);
          expect(timed("20260101000001_", "succeeded")).toEqual([true]);
          expect(yield* columns(operator, journal)).toEqual([
            ...before,
            "duration_ms Nullable(UInt64)",
          ]);
        }),
    );
});

// docs/migrations.md: "Permission or connection failures must never be
// interpreted as empty history." An empty history would replay every applied
// statement, so each case checks that nothing reached the target.
serverTests("Journal read permissions", (it) => {
  // An applied history and one pending statement, read through a proxy.
  const applied = (kind: "project" | "legacy") =>
    Effect.gen(function* () {
      const project = yield* journalProject({ kind });
      yield* project.migration(
        "create_events",
        "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* project.migration("seed", "INSERT INTO events VALUES (1),(2),(3)");
      yield* project.ok(["migrate", "apply"]);
      yield* project.migration(
        "create_copies",
        "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      const before = yield* journalEvents(project);
      expect(before).toHaveLength(4);
      return { ...project, before };
    });
  const migrationSql = /CREATE TABLE (events|copies)|INSERT INTO events/;
  // Checks that no command saw an empty history and nothing was written.
  const refused = (
    project: Effect.Success<ReturnType<typeof applied>>,
    url: string,
  ) =>
    Effect.gen(function* () {
      const faulty = yield* proxy(url);
      for (const command of [
        ["migrate", "status"],
        ["migrate", "plan"],
        ["schema", "diff"],
        ["migrate", "apply"],
      ])
        yield* project.fails(command, /ACCESS_DENIED/, faulty.url);
      expect(faulty.sent(migrationSql)).toEqual([]);
      expect(faulty.sent(/^INSERT INTO /)).toEqual([]);
      expect(yield* tables(project.operator, project.name)).not.toContain(
        "copies",
      );
      expect(yield* journalEvents(project)).toEqual(project.before);
      expect(
        yield* project.operator.rows(
          "SELECT id FROM " + project.name + ".events",
        ),
      ).toHaveLength(3);
    });

  it.effect.skipIf(!createUsers)(
    "a user who may write a project journal but not read it is refused before any migration",
    () =>
      Effect.gen(function* () {
        const project = yield* applied("project");
        const writer = yield* role(project.url, [
          "SELECT, INSERT, CREATE TABLE ON " + project.name + ".*",
          "INSERT, CREATE TABLE ON " + project.journal,
          "INSERT, CREATE TABLE ON " + project.backfills,
          "CREATE DATABASE ON clickbox.*",
        ]);
        yield* refused(project, writer.url);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "a user who may write a legacy journal but not read it is refused before any migration",
    () =>
      Effect.gen(function* () {
        const project = yield* applied("legacy");
        const writer = yield* role(project.url, [
          "SELECT, INSERT, CREATE TABLE ON " + project.name + ".*",
        ]);
        yield* project.operator.command(
          "REVOKE SELECT ON " + project.journal + " FROM " + writer.name,
        );
        yield* refused(project, writer.url);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "a user without any grant on the journal is refused, not shown an empty history",
    () =>
      Effect.gen(function* () {
        const project = yield* applied("project");
        const stranger = yield* role(project.url, [
          "SELECT, INSERT, CREATE TABLE ON " + project.name + ".*",
        ]);
        yield* refused(project, stranger.url);
      }),
  );

  it.effect.skipIf(!createUsers)(
    "a row policy that hides journal rows blocks history reads and writes",
    () =>
      Effect.gen(function* () {
        const project = yield* applied("project");
        const { operator, journal, name } = project;
        const user = yield* role(project.url, [
          "SELECT, INSERT, CREATE TABLE ON " + name + ".*",
          "SELECT, INSERT, CREATE TABLE ON " + journal,
          "CREATE DATABASE ON clickbox.*",
        ]);
        const policy = "cb_hide_" + user.name.slice(5);
        yield* Effect.acquireRelease(
          operator.command(
            "CREATE ROW POLICY " +
              policy +
              " ON " +
              journal +
              " FOR SELECT USING 0 AS restrictive TO " +
              user.name,
          ),
          () =>
            operator
              .command("DROP ROW POLICY IF EXISTS " + policy + " ON " + journal)
              .pipe(Effect.ignore),
        );
        const faulty = yield* proxy(user.url);
        for (const args of [
          ["migrate", "status"],
          ["schema", "diff"],
          ["migrate", "plan"],
          ["migrate", "apply"],
        ])
          yield* project.fails(
            args,
            /Cannot verify complete journal visibility.*row policies/,
            faulty.url,
          );
        expect(faulty.sent(migrationSql)).toEqual([]);
        expect(faulty.sent(/^INSERT INTO /)).toEqual([]);
        expect(yield* journalEvents(project)).toEqual(project.before);
        expect(yield* project.ok(["migrate", "status"])).toMatchObject({
          applied: 2,
          pending: 1,
        });
      }),
  );
});
