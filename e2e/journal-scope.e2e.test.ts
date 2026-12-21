import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { proxy } from "./proxy.ts";
import { database, serverTests } from "./server.ts";
import {
  copyJob,
  copyMigrations,
  databaseExists,
  journalProject,
  tables,
  type JournalProject,
} from "./journals/project.ts";

// Statements a read-only command must never send.
const writes = /^\s*(CREATE|INSERT|ALTER|DROP|RENAME|TRUNCATE)\b/i;

serverTests("Journal scope", (it) => {
  it.effect(
    "two projects on two databases share a journal without seeing each other's history",
    () =>
      Effect.gen(function* () {
        const a = yield* journalProject({ kind: "project" });
        const b = yield* journalProject({
          kind: "project",
          journal: a.journal,
        });
        // The same migration name with different SQL. Reading another
        // project's or database's events would report divergent history.
        yield* a.migration(
          "initial",
          "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* b.migration(
          "initial",
          "CREATE TABLE orders (id UInt64) ENGINE=MergeTree ORDER BY id",
        );
        const targets = [a.url, b.url];
        for (const project of [a, b])
          for (const url of targets)
            expect(
              (yield* project.ok(["migrate", "apply"], url)).applied,
            ).toEqual(["20260101000000_initial/migration.sql"]);
        for (const project of [a, b])
          for (const url of targets)
            expect(yield* project.ok(["migrate", "status"], url)).toMatchObject(
              {
                applied: 1,
                pending: 0,
              },
            );
        const [{ pairs }] = (yield* a.operator.rows(
          "SELECT toUInt32(uniqExact(project, database_name)) AS pairs FROM " +
            a.journal,
        )) as [{ pairs: number }];
        expect(pairs).toBe(4);

        // Leave project A on database A with an unresolved attempt.
        yield* a.migration(
          "add_country",
          "ALTER TABLE events ADD COLUMN country String",
        );
        yield* b.migration(
          "add_total",
          "ALTER TABLE orders ADD COLUMN total UInt32",
        );
        const faulty = yield* proxy(a.url, {
          rules: [{ match: /ALTER TABLE events/, fault: "loseResponse" }],
        });
        yield* a.fails(["migrate", "apply"], /Unknown outcome/, faulty.url);
        expect(yield* a.ok(["migrate", "status"])).toMatchObject({
          blocked: true,
        });
        // The same project on another database, and another project on the
        // same database, carry on.
        for (const [project, url] of [
          [a, b.url],
          [b, a.url],
          [b, b.url],
        ] as Array<[JournalProject, string]>) {
          const status = yield* project.ok(["migrate", "status"], url);
          expect(status.blocked).toBeUndefined();
          expect(
            (yield* project.ok(["migrate", "apply"], url)).applied,
          ).toHaveLength(1);
        }
        yield* a.fails(["migrate", "apply"], /Unknown outcome/);
      }),
  );

  it.effect(
    "a configured journal creates its tables under that name and a _backfills table",
    () =>
      Effect.gen(function* () {
        const ops = yield* database;
        const journal = ops.name + ".deploys";
        const project = yield* journalProject({ kind: "project", journal });
        yield* copyMigrations(project);
        yield* copyJob(project);
        expect(yield* tables(project.operator, ops.name)).toEqual([]);
        yield* project.ok(["migrate", "apply"]);
        expect(yield* tables(project.operator, ops.name)).toEqual(["deploys"]);
        yield* project.ok(["backfill", "run", "copy", "--ingestion-paused"]);
        expect(yield* tables(project.operator, ops.name)).toEqual([
          "deploys",
          "deploys_backfills",
        ]);
        const counted = (table: string) =>
          project.operator
            .rows<{ n: string }>(
              "SELECT toString(count()) AS n FROM " +
                table +
                " WHERE project={id:UUID}",
              { id: project.id },
            )
            .pipe(Effect.map(([row]) => Number(row!.n)));
        expect(yield* counted(journal)).toBe(6);
        expect(yield* counted(journal + "_backfills")).toBeGreaterThan(0);
        // Nothing of this project reached the default journal.
        for (const table of ["migrations", "backfills"])
          if ((yield* tables(project.operator, "clickbox")).includes(table))
            expect(yield* counted("clickbox." + table)).toBe(0);
      }),
  );

  it.effect(
    "a journal inside the target database stays out of adoption and drift",
    () =>
      Effect.gen(function* () {
        const project = yield* journalProject({
          kind: "project",
          journal: (db) => db + ".journal",
        });
        yield* copyMigrations(project);
        yield* copyJob(project);
        yield* project.ok(["migrate", "apply"]);
        yield* project.ok(["backfill", "run", "copy", "--ingestion-paused"]);
        expect(yield* tables(project.operator, project.name)).toEqual([
          "copies",
          "events",
          "journal",
          "journal_backfills",
        ]);
        expect(yield* project.ok(["schema", "diff"])).toEqual({ changes: [] });

        // A second project adopts the same database with the same journal.
        const other = yield* journalProject({
          kind: "project",
          journal: project.journal,
        });
        const target = project.url;
        const exported = yield* other.ok(["migrate", "adopt"], target);
        expect(exported.objects).toEqual(["copies", "events"]);
        expect(
          (yield* other.ok(["migrate", "adopt", "--apply"], target)).recorded,
        ).toBe(true);
        expect(yield* other.ok(["schema", "diff"], target)).toEqual({
          changes: [],
        });
        // One statement per adopted object.
        expect(yield* other.ok(["migrate", "status"], target)).toMatchObject({
          applied: 2,
          pending: 0,
        });
      }),
  );

  it.effect(
    "a configured journal in a missing database fails and creates nothing",
    () =>
      Effect.gen(function* () {
        const missing = "cb_missing_" + crypto.randomUUID().replaceAll("-", "");
        const project = yield* journalProject({
          kind: "project",
          journal: missing + ".migrations",
        });
        yield* copyMigrations(project);
        const faulty = yield* proxy(project.url);
        // docs/migrations.md: "Create a custom journal database first."
        yield* project.fails(
          ["migrate", "apply"],
          new RegExp(
            "Journal database " +
              missing +
              " does not exist. Create it before the first apply",
          ),
          faulty.url,
        );
        expect(faulty.sent(writes).map((seen) => seen.sql)).toEqual([]);
        expect(
          faulty.sent(/CREATE TABLE (events|copies)|INSERT INTO events/),
        ).toEqual([]);
        expect(yield* databaseExists(project.operator, missing)).toBe(false);
        expect(yield* tables(project.operator, project.name)).toEqual([]);
      }),
  );
});

// Plan, status and schema diff read the journal but never create it.
serverTests("Read-only journal commands", (it) => {
  const readOnly = (project: JournalProject) =>
    Effect.gen(function* () {
      yield* copyMigrations(project);
      const faulty = yield* proxy(project.url);
      expect(yield* project.ok(["migrate", "plan"], faulty.url)).toMatchObject({
        applied: 0,
        pending: 3,
      });
      expect(
        yield* project.ok(["migrate", "status"], faulty.url),
      ).toMatchObject({
        applied: 0,
        pending: 3,
      });
      expect(yield* project.ok(["schema", "diff"], faulty.url)).toEqual({
        changes: [],
      });
      expect(faulty.sent(writes).map((seen) => seen.sql)).toEqual([]);
      expect(yield* tables(project.operator, project.name)).toEqual([]);
    });

  it.effect("on a private project journal", () =>
    Effect.gen(function* () {
      const project = yield* journalProject({ kind: "project" });
      yield* readOnly(project);
      const [, table] = project.journal.split(".") as [string, string];
      const existing = yield* tables(project.operator, "clickbox");
      expect(existing).not.toContain(table);
      expect(existing).not.toContain(table + "_backfills");
    }),
  );

  it.effect("on the default journal", () =>
    Effect.gen(function* () {
      yield* readOnly(
        yield* journalProject({ kind: "project", journal: null }),
      );
    }),
  );

  it.effect("on a journal in a missing database", () =>
    Effect.gen(function* () {
      const missing = "cb_missing_" + crypto.randomUUID().replaceAll("-", "");
      const project = yield* journalProject({
        kind: "project",
        journal: missing + ".migrations",
      });
      yield* readOnly(project);
      expect(yield* databaseExists(project.operator, missing)).toBe(false);
    }),
  );

  it.effect("on a legacy project", () =>
    Effect.gen(function* () {
      yield* readOnly(yield* journalProject({ kind: "legacy" }));
    }),
  );
});
