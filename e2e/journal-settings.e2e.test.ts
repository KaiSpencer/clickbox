import { rename } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { Database, readSettings } from "@clickbox/core";
import { readSchema } from "@clickbox/migrations/catalog";
import { JournalName, MigrationJournal } from "@clickbox/migrations/journal";
import { cli, clickboxJson, run } from "./fixtures.ts";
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
// the history, a statement looks pending although it was applied. With a part of
// the live schema, a view that a change breaks is not found.
serverTests("Reads and user settings", (it) => {
  const test = it.effect.skipIf(!createUsers);
  const projectOn = Effect.fnUntraced(function* (
    start: typeof fixture | typeof emptyProject,
  ) {
    const p = yield* start;
    const admin = yield* connect(p.url);
    const command = (
      url: string,
      args: string[],
      failure?: RegExp,
    ): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.dir) as any;
    return {
      ...p,
      run: command,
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

  test("does not let a seed skip a view that fails", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command(
        "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      // Only the server has this view, so the local check cannot find it.
      yield* p.command(
        "CREATE MATERIALIZED VIEW fails TO copies AS SELECT throwIf(id = 1) + id AS id FROM events",
      );
      yield* p.addMigration("seed", "INSERT INTO events VALUES (1)");
      const ignore = "materialized_views_ignore_errors = 1";
      const history = yield* p.history;
      // Nothing is recorded if the server does not allow the setting.
      yield* p.run(
        yield* p.user(ignore + " CONST"),
        ["migrate", "apply"],
        /seed.*Set materialized_views_ignore_errors = 0 for the account.*Nothing was sent/,
      );
      expect(yield* p.history).toEqual(history);
      expect(yield* p.rows("SELECT id FROM events")).toEqual([]);
      // An account that has the right value needs no right to change it.
      const strict = yield* p.user(
        "materialized_views_ignore_errors = 0 CONST",
      );
      yield* p.command("DROP VIEW fails SYNC");
      yield* p.run(strict, ["migrate", "apply"]);
      yield* p.command(
        "CREATE MATERIALIZED VIEW fails TO copies AS SELECT throwIf(id = 2) + id AS id FROM events",
      );
      yield* p.addMigration("more", "INSERT INTO events VALUES (2)");
      yield* p.run(
        yield* p.user(ignore),
        ["migrate", "apply"],
        /uncertain|unknown/i,
      );
      // As without that setting: the view failed, so nobody knows what is there.
      expect((yield* p.history).at(-1)).toMatchObject({
        path: expect.stringContaining("more"),
        phase: "unknown",
      });
    }));

  test("writes no migration if accept cannot prepare the history", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      const url = yield* p.user(undefined, [
        `ALL ON ${p.database}.*`,
        "SELECT ON system.*",
        `SELECT, INSERT ON ${p.journal}`,
        `SELECT ON ${p.backfills}`,
      ]);
      const files = p.fs.readDirectory(p.migrations);
      const before = yield* files;
      const { confirmation } = yield* p.run(url, ["schema", "accept"]);
      const accept = ["schema", "accept", "--confirm", confirmation];
      yield* p.run(url, accept, /ACCESS_DENIED/);
      expect(yield* files).toEqual(before);
      yield* p.run(yield* p.user(), accept);
      expect(yield* files).toHaveLength(before.length + 1);
      expect(yield* p.run(p.url, ["schema", "diff"])).toEqual({ changes: [] });
    }));

  test("says what to do with the migration if accept cannot check it", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      const { confirmation } = yield* p.run(p.url, ["schema", "accept"]);
      // Someone breaks the history right before accept writes its file.
      const broken = yield* p.addMigration("broken", "SELECT 1");
      const inside = join(p.migrations, broken);
      const outside = join(p.dir, broken);
      yield* p.fs.rename(inside, outside);
      const net = yield* proxy(p.url, {
        rules: [
          {
            match: /^CREATE TABLE IF NOT EXISTS/,
            once: true,
            fault: {
              holdRequest: () => rename(outside, inside),
            },
          },
        ],
      });
      yield* p.run(
        net.url,
        ["schema", "accept", "--confirm", confirmation],
        /broken.*Nothing was recorded\. Delete \S+_accept_drift and preview again/,
      );
      expect((yield* p.history).filter((e) => e.phase === "accepted")).toEqual(
        [],
      );
    }));

  test("says what to do if accept gets no answer from the history", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.command("ALTER TABLE events ADD COLUMN extra UInt8");
      const { confirmation } = yield* p.run(p.url, ["schema", "accept"]);
      const net = yield* proxy(p.url, {
        rules: [{ match: /INSERT INTO[^]*"accepted"/, fault: "loseResponse" }],
      });
      yield* p.run(
        net.url,
        ["schema", "accept", "--confirm", confirmation],
        /may be there or still arrive.*Keep .*_accept_drift.*Look at migrate status/,
      );
      expect(net.sent(/"accepted"/)).toHaveLength(1);
      expect(yield* p.run(p.url, ["migrate", "status"])).toMatchObject({
        pending: 0,
      });
    }));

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
        const refusal = new RegExp(
          `Set ${name} = '[^,]*' for the account or in its settings profile`,
        );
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
          /Set read_overflow_mode = 'throw' for the account/,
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

  test("works for a user whose query cache refuses such queries", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const url = yield* p.user("use_query_cache = 1, query_cache_ttl = 600");
      yield* p.addMigration("more", "INSERT INTO events VALUES (2)");
      expect((yield* p.run(url, ["migrate", "apply"])).applied).toHaveLength(1);
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 0,
      });
    }));

  // The second one leaves the only row of the history.
  for (const filter of ["blockSize() = 2", "rowNumberInAllBlocks() < 2"])
    test(`names the filter ${filter}`, () =>
      Effect.gen(function* () {
        const p = yield* seeded;
        if (!(yield* knows(p, "filter"))) return;
        const history = yield* p.history;
        const net = yield* proxy(yield* p.user(`filter = '${filter}'`));
        yield* p.run(net.url, ["migrate", "apply"], /Set filter = '' for this/);
        expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
        expect(yield* p.history).toEqual(history);
      }));
  test("does not blame a filter for a journal without a column", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      yield* p.command(`ALTER TABLE ${p.journal} DROP COLUMN digest`);
      yield* p.run(
        yield* p.user(),
        ["migrate", "status"],
        /UNKNOWN_IDENTIFIER/,
      );
    }));
  test("does not send a filter from CLICKBOX_URL with a read", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      if (!(yield* knows(p, "filter"))) return;
      const url = new URL(p.url);
      url.searchParams.set("clickhouse_setting_filter", "blockSize() = 2");
      expect(yield* p.run(url.href, ["migrate", "status"])).toMatchObject({
        applied: 2,
        pending: 0,
      });
    }));

  // A setting of a profile is not in CLICKBOX_URL, and `limit` cannot be asked.
  const inProfile = Effect.fnUntraced(function* (
    p: Effect.Success<typeof project>,
    settings: string,
  ) {
    const url = yield* p.user();
    const { username } = new URL(url);
    const profile = username + "_profile";
    yield* Effect.acquireRelease(
      p.command(`CREATE SETTINGS PROFILE ${profile} SETTINGS ${settings}`),
      () => Effect.orDie(p.command(`DROP SETTINGS PROFILE ${profile}`)),
    );
    yield* p.command(`ALTER USER ${username} SETTINGS PROFILE '${profile}'`);
    return url;
  });

  const few = "limit = 2, max_threads = 1";
  test("finds the last view that a change breaks", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
      yield* p.run(p.url, ["migrate", "apply"]);
      for (const n of ["x", "y"])
        yield* p.command(`CREATE VIEW ${n} AS SELECT 1 AS id`);
      yield* p.command("CREATE VIEW z AS SELECT a FROM events");
      yield* p.addMigration("drop", "ALTER TABLE events DROP COLUMN a");
      const net = yield* proxy(yield* inProfile(p, few));
      for (const action of ["plan", "apply"])
        yield* p.run(net.url, ["migrate", action], /\.z\b/);
      expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
      const reads = net.sent(/^\s*(SELECT|WITH|EXISTS)\b/);
      expect(reads.length).toBeGreaterThan(0);
      for (const { params } of reads) expect(params.get("limit")).toBe("0");
    }));
  test("lists every dictionary that can use a dropped one", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const create = (name: string) =>
        `CREATE DICTIONARY ${name} (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'events')) LAYOUT(FLAT()) LIFETIME(0)`;
      yield* p.addMigration("d", create("d"));
      yield* p.run(p.url, ["migrate", "apply"]);
      for (const n of ["x", "y", "z"]) yield* p.command(create(n));
      yield* p.addMigration("drop", "DROP DICTIONARY d");
      const plan = yield* p.run(yield* inProfile(p, few), ["migrate", "plan"]);
      for (const n of ["x", "y", "z"])
        expect(JSON.stringify(plan)).toMatch(new RegExp(`\\b${n}\\b`));
    }));

  test("lets a query choose its own settings and keeps those of a write", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const net = yield* proxy(yield* p.user("offset = 1"));
      const { rows, command } = yield* Database.pipe(
        Effect.provide(Database.borrow(yield* connect(net.url))),
      );
      expect(yield* rows("SELECT number FROM numbers(3)")).toHaveLength(3);
      expect(
        yield* rows("SELECT number FROM numbers(3) SETTINGS limit = 2"),
      ).toHaveLength(2);
      yield* command("INSERT INTO events SELECT 7");
      const [write] = net.sent(/^INSERT/);
      for (const name of Object.keys(readSettings))
        expect(write!.params.has(name)).toBe(false);
    }));

  // `check --compare live` sends the names of all managed tables, the longest
  // value that Clickbox puts into a URL. The server accepts 1 MiB, and 128 KiB for
  // one value.
  test("stays below the URL limit with 2,500 tables", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const net = yield* proxy(p.url);
      const names = Array.from({ length: 2_500 }, (_, i) =>
        ("t" + i).padEnd(40, "_"),
      );
      const db = yield* Database.pipe(
        Effect.provide(Database.borrow(yield* connect(net.url))),
      );
      const found = yield* readSchema(db, new Set(["events", ...names]));
      expect(found.map((t) => t.name)).toEqual(["events"]);
      const [read] = net.sent(/create_table_query/);
      expect(read!.path.length).toBeGreaterThan(100_000);
      expect(read!.path.length).toBeLessThan(200_000);
      // The settings are only a small part of that.
      expect(String(new URLSearchParams(readSettings)).length).toBeLessThan(
        1000,
      );
    }));

  test("works if every setting is locked at its default", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      yield* p.addMigration("a", "ALTER TABLE events ADD COLUMN a String");
      const url = yield* p.user(
        [
          ...Object.entries(readSettings),
          ...((yield* knows(p, "page")) ? [["page", "0"]] : []),
        ]
          .map(([name, value]) => `${name} = '${value}' READONLY`)
          .join(", "),
      );
      expect(yield* p.run(url, ["migrate", "status"])).toMatchObject({
        pending: 1,
      });
      const { applied } = yield* p.run(url, ["migrate", "apply"]);
      expect(applied).toHaveLength(1);
    }));

  test("stops every command if a limit is locked at another value", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const refusal =
        /Set limit = '0' for the account or in its settings profile/;
      const net = yield* proxy(
        yield* p.user("limit = 1000 READONLY, max_threads = 1"),
      );
      for (const args of [
        ["migrate", "status"],
        ["migrate", "plan"],
        ["migrate", "apply"],
        ["schema", "diff"],
        // This rewords the error of its first read.
        ["migrate", "adopt"],
      ])
        yield* p.run(net.url, args, refusal);
      expect(net.sent(/^\s*(INSERT|CREATE|ALTER|DROP)\b/)).toEqual([]);
      yield* p.file("q.sql", "SELECT id FROM events");
      yield* p.file(
        "schema/events.sql",
        "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id;",
      );
      for (const args of [
        ["explain", "q.sql"],
        ["check", "--live", "q.sql"],
        ["check", "--source", "desired", "--compare", "live", "q.sql"],
      ])
        yield* run([process.execPath, cli, ...args], net.url, refusal, p.dir);
    }));

  // The question about the settings must not change these.
  test("words other errors of a connection as before", () =>
    Effect.gen(function* () {
      const p = yield* projectOn(emptyProject);
      // adopt refuses to overwrite one before it reads anything.
      yield* p.fs.remove(p.dir + "/schema", { recursive: true });
      const login = new URL(p.url);
      login.password = "wrong";
      const unreachable = "http://127.0.0.1:1";
      for (const url of [login.href, unreachable])
        yield* p.run(
          url,
          ["migrate", "adopt"],
          /Cannot verify database-wide SHOW TABLES\. Grant SHOW TABLES/,
        );
      yield* p.addMigration("a", "CREATE TABLE a (id UInt8) ENGINE = Memory");
      yield* p.run(
        login.href,
        ["migrate", "status"],
        /request failed \(\w+\)\. Check the target and credentials\./,
      );
      yield* p.run(
        unreachable,
        ["migrate", "status"],
        /request failed\. Check the target and credentials\./,
      );
    }));

  test("asks once for each connection, and never offline", () =>
    Effect.gen(function* () {
      const p = yield* seeded;
      const net = yield* proxy(p.url);
      yield* p.run(net.url, ["migrate", "check"]);
      expect(net.sent(/^/)).toEqual([]);
      yield* p.run(net.url, ["migrate", "status"]);
      // The command, the version check and the advice about replicas.
      expect(net.sent(/^SELECT 1$/m)).toHaveLength(3);
      expect(net.sent(/^/)).toHaveLength(9);
      const { length } = net.sent(/^/);
      yield* clickboxJson(
        ["migrate", "create", "later"],
        net.url,
        undefined,
        p.dir,
      );
      expect(net.sent(/^/)).toHaveLength(length);
    }));
});
