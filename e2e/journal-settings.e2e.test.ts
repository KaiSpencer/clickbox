import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { JournalName, MigrationJournal } from "@clickbox/migrations/journal";
import { clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import {
  connect,
  createUsers,
  emptyProject,
  fixture,
  role,
  serverTests,
} from "./server.ts";

// Settings of the user can cut a result short without an error. With a part of
// the history, a statement looks pending although it was applied.
serverTests("Journals and user settings", (it) => {
  const test = it.effect.skipIf(!createUsers);
  const projectOn = Effect.fnUntraced(function* (
    start: typeof fixture | typeof emptyProject,
  ) {
    const p = yield* start;
    const admin = yield* connect(p.url);
    const run = (
      url: string,
      args: string[],
      failure?: RegExp,
    ): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.dir) as any;
    return {
      ...p,
      run,
      history: p.rows(
        `SELECT path, attempt, phase FROM ${p.journal} WHERE database_name = currentDatabase() ORDER BY recorded_at, phase DESC`,
      ) as Effect.Effect<{ path: string; attempt: string; phase: string }[]>,
      user: Effect.fn(function* (settings?: string, grants?: string[]) {
        const user = yield* role(
          p.url,
          grants ?? [
            `ALL ON ${p.database}.*`,
            "SELECT ON system.*",
            `SELECT, INSERT, CREATE TABLE ON ${p.journal}`,
            `SELECT ON ${p.backfills}`,
            "CREATE DATABASE ON clickbox.*",
          ],
        );
        if (settings)
          yield* Effect.promise(() =>
            admin.command({
              query: `ALTER USER ${user.name} SETTINGS ${settings}`,
            }),
          );
        return user.url;
      }),
    };
  });
  const project = projectOn(fixture);
  // Without a journal.
  const fresh = Effect.gen(function* () {
    const p = yield* projectOn(emptyProject);
    yield* p.addMigration(
      "first",
      "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
    );
    return p;
  });
  const seeded = Effect.gen(function* () {
    const p = yield* project;
    yield* p.addMigration("seed", "INSERT INTO events VALUES (1)");
    yield* p.run(p.url, ["migrate", "apply"]);
    return p;
  });

  test("does not send an applied INSERT again", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user("limit = 2, max_threads = 1");
      expect(yield* p.run(url, ["migrate", "plan"])).toMatchObject({
        pending: 0,
      });
      expect(yield* p.run(url, ["migrate", "apply"])).toEqual({ applied: [] });
      expect(yield* p.rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
    }));

  // Other queries of apply stop for this user before the first statement. So
  // this uses only the journal.
  test("records the duration and the table", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const url = yield* p.user("limit = 1");
      const id = crypto.randomUUID();
      yield* Effect.flatMap(MigrationJournal, (journal) =>
        journal.append({
          path: "a",
          digest: "d",
          attempt: "1",
          phase: "succeeded",
          duration_ms: "5",
          table_ids: "ids",
        }),
      ).pipe(
        Effect.provide(MigrationJournal.clickhouse(id)),
        Effect.provideService(JournalName, p.journal),
        Effect.provide(Database.borrow(yield* connect(url))),
      );
      expect(
        yield* p.rows(
          `SELECT toString(duration_ms) AS duration, table_ids FROM ${p.journal} WHERE project = '${id}'`,
        ),
      ).toEqual([{ duration: "5", table_ids: "ids" }]);
    }));

  test("does not record a refused attempt as done", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
      const weak = yield* p.user(undefined, [
        `SELECT ON ${p.database}.*`,
        "SELECT ON system.*",
        `SELECT, INSERT, CREATE TABLE ON ${p.journal}`,
        `SELECT ON ${p.backfills}`,
        "CREATE DATABASE ON clickbox.*",
      ]);
      yield* p.run(weak, ["migrate", "apply"], /ACCESS_DENIED/);
      yield* p.run(p.url, ["migrate", "apply"]);
      const history = yield* p.history;
      const refused = history.findIndex((e) => e.phase === "failed");
      expect(refused).toBeGreaterThan(0);
      // The result ends just before the row that says so.
      const url = yield* p.user(`limit = ${refused}, max_threads = 1`);
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 0,
      });
      yield* p.run(
        url,
        ["migrate", "resolve", history[refused]!.attempt],
        /Expected the exact unresolved attempt ID/,
      );
      expect(yield* p.history).toEqual(history);
    }));

  const knows = (p: Effect.Success<typeof project>, name: string) =>
    Effect.map(
      p.rows(`SELECT 1 FROM system.settings WHERE name = '${name}'`),
      (rows) => rows.length > 0,
    );
  // Hides the last events of every history.
  const filterTable = (p: Effect.Success<typeof project>) =>
    `additional_table_filters = '{\\'${p.journal}\\': \\'phase = \\\\\\'started\\\\\\'\\'}'`;

  for (const [name, setting] of [
    ["read_overflow_mode", "read_overflow_mode = 'break'"],
    ["offset", "offset = 1"],
    [
      "additional_result_filter",
      "additional_result_filter = 'phase != \\'verified\\''",
    ],
    ["page", "limit = 2, page = 2"],
    ["additional_table_filters", undefined],
  ] as const) {
    test(`changes ${name}`, () =>
      Effect.gen(function* () {
        const p = yield* seeded;
        if (!(yield* knows(p, name))) return;
        const url = yield* p.user(
          (setting ?? filterTable(p)) + ", readonly = 2",
        );
        expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
          applied: 2,
          pending: 0,
        });
      }));
    test(`names ${name} if it may not change it`, () =>
      Effect.gen(function* () {
        const p = yield* seeded;
        if (!(yield* knows(p, name))) return;
        const history = yield* p.history;
        yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
        const net = yield* proxy(
          yield* p.user((setting ?? filterTable(p)) + " READONLY"),
        );
        const refusal = new RegExp(`Set ${name} = '[^,]*for this user`);
        for (const action of ["status", "apply"])
          yield* p.run(net.url, ["migrate", action], refusal);
        expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
        expect(yield* p.history).toEqual(history);
      }));
  }

  test("names a wrong setting before the first statement of a project", () =>
    Effect.gen(function* () {
      const p = yield* fresh;
      const net = yield* proxy(
        yield* p.user("read_overflow_mode = 'break' READONLY"),
      );
      for (const action of ["status", "apply"])
        yield* p.run(
          net.url,
          ["migrate", action],
          /Set read_overflow_mode = 'throw' \(now 'break'\) for this user/,
        );
      expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
      expect(
        yield* p.rows(
          "SELECT name FROM system.tables WHERE database = currentDatabase()",
        ),
      ).toEqual([]);
    }));

  test("does not take a missing row for an empty history", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user(
        "empty_result_for_aggregation_by_empty_set = 1",
      );
      yield* p.run(url, ["migrate", "status"]);
      // Another project has used the journal, and this one has not.
      yield* p.command(`TRUNCATE TABLE ${p.journal}`);
      yield* p.command("DROP TABLE events SYNC");
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        applied: 0,
        pending: 2,
      });
    }));

  test("does not read an old history from the query cache", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user(
        "use_query_cache = 1, query_cache_ttl = 600, query_cache_nondeterministic_function_handling = 'save', query_cache_system_table_handling = 'save'",
      );
      yield* p.run(url, ["migrate", "status"]);
      yield* p.addMigration("more", "INSERT INTO events VALUES (2)");
      yield* p.run(p.url, ["migrate", "apply"]);
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        applied: 3,
        pending: 0,
      });
      expect(yield* p.run(url, ["migrate", "apply"])).toEqual({ applied: [] });
      expect(yield* p.rows("SELECT id FROM events ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
      ]);
    }));

  // The commands cannot run for such a user, because other queries of theirs
  // fail with the same error. So this reads only the journal.
  test("reads the history if the query cache refuses to store it", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user("use_query_cache = 1, query_cache_ttl = 600");
      const [row] = yield* p.rows(
        `SELECT any(project) AS id FROM ${p.journal}`,
      );
      const { id } = row as { id: string };
      const read = Effect.flatMap(MigrationJournal, (j) => j.read).pipe(
        Effect.provide(MigrationJournal.clickhouse(id)),
        Effect.provideService(JournalName, p.journal),
        Effect.provide(Database.borrow(yield* connect(url))),
      );
      const before = yield* read;
      expect(before.length).toBeGreaterThan(0);
      yield* p.addMigration("more", "INSERT INTO events VALUES (2)");
      yield* p.run(p.url, ["migrate", "apply"]);
      expect((yield* read).length).toBeGreaterThan(before.length);
    }));

  test("names a filter for results that hides the history", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      if (!(yield* knows(p, "filter"))) return;
      const history = yield* p.history;
      const net = yield* proxy(yield* p.user("filter = 'blockSize() = 2'"));
      yield* p.run(net.url, ["migrate", "apply"], /Set filter = '' for this/);
      expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
      expect(yield* p.history).toEqual(history);
    }));

  test("works with a page or a limit that cannot be changed", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const page = (yield* knows(p, "page")) ? "page = 1 READONLY, " : "";
      const url = yield* p.user(page + "limit = 2 READONLY");
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        applied: 2,
        pending: 0,
      });
    }));

  test("works for a user who may not change these settings", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user(
        "limit = 1000 READONLY, result_overflow_mode = 'break' READONLY, skip_unavailable_shards = 1 READONLY, use_query_cache = 0 READONLY, read_overflow_mode = 'throw' READONLY, use_query_condition_cache = 1 READONLY, optimize_use_projections = 1 READONLY",
      );
      yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 1,
      });
      const { applied } = yield* p.run(url, ["migrate", "apply"]);
      expect(applied).toHaveLength(1);
    }));
});
