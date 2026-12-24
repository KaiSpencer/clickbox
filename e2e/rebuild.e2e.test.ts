import { expect } from "@effect/vitest";
import { Effect, Option, Schedule } from "effect";
import { cp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reload } from "./backfill-jobs.ts";
import { STARTED, hold, start } from "./hold.ts";
import { proxy } from "./proxy.ts";
import {
  COPY,
  CREATE,
  OLD_COPY,
  asOldVersion,
  created,
  faulty,
  hidesOld,
  paused,
  project,
  rebuildSql,
  userWith,
  waiting,
} from "./rebuild-project.ts";
import { connect, createUsers, role, serverTests } from "./server.ts";

serverTests("Rebuild", (it) => {
  it.effect("copies a table whose definition is not UTF-8", () =>
    Effect.gen(function* () {
      const columns = "id UInt32, e Enum8('\\xFF' = 1, '\\xFE' = 2), v String";
      const engine = "ENGINE=MergeTree PARTITION BY";
      const p = yield* created({
        table: `CREATE TABLE events (${columns}) ${engine} v = '\\xFF' ORDER BY id`,
        rows: "INSERT INTO events SELECT number, number % 2 + 1, if(number < 3, '\\xFF', '\\xFE') FROM numbers(4)",
        // The new table finds the old partitions with their key.
        sql: rebuildSql(
          `(${columns}) ${engine} (v = '\\xFF', id % 2) ORDER BY (v, id)`,
          "id, e, v",
        ),
      });
      yield* p.finish();
    }),
  );
  it.effect("goes through every step and keeps stored values", () =>
    Effect.gen(function* () {
      const p = yield* project({
        table:
          "CREATE TABLE events (id UInt32, day Date, v String, m DateTime64(6) MATERIALIZED now64(6), a UInt64 ALIAS id + 1) ENGINE=MergeTree PARTITION BY (toYYYYMM(day), day) ORDER BY id;\nCREATE TABLE seen (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW mv TO seen AS SELECT id FROM events",
        rows: "INSERT INTO events (id, day, v) SELECT number, toDate('2026-01-01') + number * 20, toString(number) FROM numbers(4)",
        sql: rebuildSql(
          "(id UInt32, day Date, v String, m DateTime64(6) MATERIALIZED now64(6), a UInt64 ALIAS id + 1) ENGINE=MergeTree ORDER BY (v, id)",
          "id, day, v, m",
          "SETTINGS insert_allow_materialized_columns = 1 ",
        ),
      });
      const plan = yield* p.cmd(["migrate", "plan"]);
      expect(plan.confirmation).toBeUndefined();
      expect(plan.blocker).toMatchObject({
        path: p.rebuilds + "/migration.sql#00000002",
        rebuild: "events",
        reason: expect.stringMatching(/4 rows .* free.*read it: mv/),
      });
      yield* p.cmd(["migrate", "apply"], waiting);
      yield* p.cmd(["migrate", "apply"], waiting);
      expect(yield* p.count("events_new")).toBe(0);
      yield* p.rebuild("run", [], /Pause all writes to events/);
      expect(yield* p.rebuild("status")).toMatchObject({
        state: "pending",
        total: 4,
      });
      expect(
        yield* p.rebuild("run", ["--batches", "1", ...paused]),
      ).toMatchObject({
        state: "paused",
        completed: 1,
        next: expect.stringContaining("Keep writes to events paused"),
      });
      yield* p.cmd(["migrate", "apply"], /1 of 4 batches/);
      expect(yield* p.rebuild("pause")).toMatchObject({
        state: "pause requested",
      });
      yield* p.rebuild("run", paused, /rebuild resume events/);
      expect(yield* p.rebuild("resume", paused)).toMatchObject({
        state: "verified",
        next: expect.stringContaining("Keep writes to events paused"),
      });
      expect(yield* p.rebuild("run", paused)).toMatchObject({
        state: "verified",
      });
      const done = yield* p.apply();
      expect(done.applied).toHaveLength(3);
      expect(
        yield* p.rows(
          "SELECT (SELECT groupArray((id, day, v, m)) FROM (SELECT * , m FROM events ORDER BY id)) = (SELECT groupArray((id, day, v, m)) FROM (SELECT *, m FROM events_old_1 ORDER BY id)) AS same",
        ),
      ).toEqual([{ same: 1 }]);
      // The copy did not run the view, and new rows do.
      expect(yield* p.count("seen")).toBe(4);
      yield* p.command(
        "INSERT INTO events (id, day, v) VALUES (9, '2026-05-01', 'x')",
      );
      expect(yield* p.count("seen")).toBe(5);
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
      yield* p.cmd(["migrate", "revert", p.rebuilds], /no automatic inverse/);
      yield* p.rebuild(
        "status",
        [],
        /rebuild is done\..*no changes to it since the copy\."/,
      );
    }),
  );

  it.effect("changes an integer to a larger type", () =>
    Effect.gen(function* () {
      const p = yield* created({
        sql: rebuildSql(
          "(id UInt64, day Date, v String) ENGINE=MergeTree ORDER BY (id, v)",
        ),
      });
      yield* p.rebuild("run", paused);
      yield* p.apply();
      expect(
        yield* p.rows(
          "SELECT toTypeName(id) AS type, toUInt32(sum(id)) AS n FROM events GROUP BY 1",
        ),
      ).toEqual([{ type: "UInt64", n: 6 }]);
    }),
  );
  it.effect(
    "applies at once when there are no rows, and never sends the copy",
    () =>
      Effect.gen(function* () {
        const p = yield* project({ rows: "" });
        const seen = yield* proxy(p.url);
        expect((yield* p.apply(seen.url)).applied).toHaveLength(4);
        expect(seen.sent(COPY)).toHaveLength(0);
        expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
      }),
  );

  const wide =
    "(id UInt64, day Date, v String) ENGINE=MergeTree ORDER BY (id, v)";
  const viewed =
    "CREATE TABLE events (id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY id;\nCREATE VIEW ids AS SELECT id FROM events";
  it.effect("keeps the projections of the new table", () =>
    Effect.gen(function* () {
      const kept = "PROJECTION q (SELECT * ORDER BY day)";
      const again = "PROJECTION p (SELECT id, v ORDER BY v)";
      const p = yield* project({
        table: `CREATE TABLE events (id UInt32, day Date, v String, ${kept}, ${again}) ENGINE=MergeTree PARTITION BY day ORDER BY id`,
        before: "ALTER TABLE events DROP PROJECTION p",
        sql: rebuildSql(
          `(id UInt32, day Date, v String, ${kept}) ENGINE=MergeTree PARTITION BY day ORDER BY (v, id)`,
        ),
      });
      yield* p.cmd(["migrate", "apply"], waiting);
      yield* p.finish();
      expect(
        yield* p.rows(
          "SELECT DISTINCT projections FROM system.parts WHERE database=currentDatabase() AND table='events' AND active",
        ),
      ).toEqual([{ projections: ["q"] }]);
      // The files of the dropped one belong to the old table.
      yield* p.addMigration(
        "projections",
        `ALTER TABLE events ADD ${again};\nALTER TABLE events_old_1 ADD ${again}`,
      );
      const { statements } = yield* p.cmd(["migrate", "plan"]);
      const warnings = statements.map((s: any) => s.warning);
      expect(warnings[0]).not.toContain("had a projection p before");
      expect(warnings[1]).toContain("events_old_1 had a projection p before");
      yield* p.apply();
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );

  it.effect("keeps a view that reads the table", () =>
    Effect.gen(function* () {
      const p = yield* created({ table: viewed });
      yield* p.rebuild("run", paused);
      yield* p.apply();
      yield* p.command("INSERT INTO events VALUES (10, '2026-01-01', 'new')");
      expect(yield* p.count("ids")).toBe(5);
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );
  it.effect("changes a type only without a view that has the old one", () =>
    Effect.gen(function* () {
      const p = yield* project({ table: viewed, sql: rebuildSql(wide) });
      yield* p.cmd(["migrate", "plan"], /View ids uses .*Drop the view first/);
      expect(yield* p.uuid("events_new")).toBeUndefined();
    }),
  );
  it.effect("changes a type between two migrations for the view", () =>
    Effect.gen(function* () {
      const p = yield* created({
        table: viewed,
        before: "DROP VIEW ids",
        sql: rebuildSql(wide),
      });
      yield* p.addMigration("view", "CREATE VIEW ids AS SELECT id FROM events");
      yield* p.rebuild("run", paused);
      // The rebuild ends, and the next migration does not.
      const net = yield* faulty(p.url, {
        match: /^\s*CREATE VIEW/,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      yield* p.rebuild(
        "status",
        [],
        /old rows in events_old_1.*no changes to it since/,
      );
      const attempt = net.sent(/^\s*CREATE VIEW/)[0]!.queryId!;
      yield* p.cmd(["migrate", "resolve", attempt]);
      expect(
        yield* p.rows(
          "SELECT toTypeName(id) AS type, toUInt32(sum(id)) AS n FROM ids GROUP BY 1",
        ),
      ).toEqual([{ type: "UInt64", n: 6 }]);
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );
  it.effect("does not end a later pause with two resumes", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("pause");
      const slow = yield* hold(p.url, (sql) => /\.resume"/.test(sql));
      const late = start(p, slow.url, [
        "rebuild",
        "resume",
        "events",
        ...paused,
      ]);
      yield* slow.waiting;
      yield* p.rebuild("resume", [...paused, "--batches", "1"]);
      yield* p.rebuild("pause");
      slow.release();
      expect(yield* Effect.promise(() => late)).toContain("paused");
      yield* p.rebuild("run", paused, /rebuild resume events/);
      yield* p.rebuild("resume", paused);
      yield* p.finish();
    }),
  );
  it.effect("pauses a run between two batches", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const slow = yield* hold(p.url, (sql) => COPY.test(sql));
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      yield* p.rebuild("pause");
      slow.release();
      expect(yield* Effect.promise(() => run)).toContain(
        "paused · 1/2 batches",
      );
      expect(slow.sent(COPY)).toHaveLength(1);
      yield* p.rebuild("resume", paused);
      yield* p.finish();
    }),
  );

  it.effect("stops the swap when rows arrive while apply runs", () =>
    Effect.gen(function* () {
      const p = yield* project({ rows: "" });
      const slow = yield* hold(p.url, (sql) => CREATE.test(sql));
      const { confirmation } = yield* p.cmd(["migrate", "plan"]);
      const apply = start(p, slow.url, [
        "migrate",
        "apply",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      yield* p.command("INSERT INTO events VALUES (1, '2026-01-01', 'late')");
      slow.release();
      expect(yield* Effect.promise(() => apply)).toMatch(
        /not copied yet.*not sent/s,
      );
      expect(slow.sent(/EXCHANGE TABLES/)).toHaveLength(0);
      // The copy statement is recorded by now, and the copy still has to run.
      yield* p.cmd(["migrate", "apply"], /holds 1 rows/);
      yield* p.finish(1);
    }),
  );

  // What each of these leaves behind must stop the swap, and restart repairs it.
  it.effect.each([
    ["an insert", "INSERT INTO events VALUES (9, '2026-01-01', 'late')"],
    [
      "an update",
      "ALTER TABLE events UPDATE v = 'x' WHERE id = 1 SETTINGS mutations_sync = 1",
    ],
    ["a delete", "DELETE FROM events WHERE id = 1"],
    ["a dropped partition", "ALTER TABLE events DROP PARTITION '2026-01-01'"],
  ] as const)("notices %s after the copy was verified", ([, sql]) =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const { confirmation } = yield* p.cmd(["migrate", "plan"]);
      yield* p.command(sql);
      yield* p.cmd(
        ["migrate", "apply", "--confirm", confirmation],
        /was written to after the copy started/,
      );
      yield* p.rebuild("run", paused, /was written to after the copy started/);
      yield* p.restart();
      yield* p.finish(yield* p.count("events"));
    }),
  );
  it.effect("does not mistake a merge for a write", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.command("INSERT INTO events VALUES (4, '2026-01-01', '4')");
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      yield* p.command("OPTIMIZE TABLE events FINAL");
      yield* p.finish(5);
    }),
  );
  it.effect("notices other values in as many rows of the new table", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      yield* p.command(
        "INSERT INTO events_new SELECT 1, day, v FROM events_new WHERE id = 2",
      );
      yield* p.command(
        "ALTER TABLE events_new DELETE WHERE id = 2 SETTINGS mutations_sync = 1",
      );
      expect(yield* p.count("events_new")).toBe(4);
      yield* p.apply(p.url, /events_new was written to after/);
      expect(yield* p.count("events_old_1").pipe(Effect.option)).toEqual(
        Option.none(),
      );
    }),
  );
  it.effect("does not verify a copy that something is changing", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      yield* p.command("SYSTEM STOP MERGES events_new");
      yield* p.command("ALTER TABLE events_new DELETE WHERE id = 99");
      yield* p.rebuild("run", paused, /Something else is changing this table/);
      yield* p.command("SYSTEM START MERGES events_new");
      yield* p.command(
        "ALTER TABLE events_new DELETE WHERE id = 98 SETTINGS mutations_sync = 1",
      );
      yield* p.finish();
    }),
  );
  it.effect("notices a part that somebody drops from the new table", () =>
    Effect.gen(function* () {
      const p = yield* created({
        sql: rebuildSql(
          "(id UInt32, day Date, v String) ENGINE=MergeTree ORDER BY (v, id)",
        ),
      });
      yield* p.command("SYSTEM STOP MERGES events_new");
      yield* p.rebuild("run", paused);
      yield* p.command("ALTER TABLE events_new DROP PART 'all_1_1_0'");
      yield* p.apply(p.url, /another number of rows/);
    }),
  );
  it.effect("notices rows that somebody writes to the new table", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      yield* p.command(
        "INSERT INTO events_new VALUES (9, '2026-01-01', 'late')",
      );
      yield* p.apply(p.url, /events_new was written to after/);
      yield* p.restart();
      // Nothing was recorded for these.
      yield* p.command(
        "INSERT INTO events_new VALUES (9, '2026-01-01', 'late')",
      );
      yield* p.rebuild("run", paused, /rows that no recorded copy wrote/);
      yield* p.restart();
      yield* p.finish();
    }),
  );
  it.effect("reports a write between the last check and the swap", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      // What fails later must not hide it.
      yield* p.addMigration(
        "later",
        "CREATE TABLE later (id UInt8) ENGINE=MergeTree ORDER BY id",
      );
      const slow = yield* hold(p.url, (sql) => /^\s*EXCHANGE/.test(sql));
      const { confirmation } = yield* p.cmd(["migrate", "plan"]);
      const apply = start(p, slow.url, [
        "migrate",
        "apply",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      yield* p.command("INSERT INTO events VALUES (9, '2026-01-01', 'late')");
      slow.release();
      expect(yield* Effect.promise(() => apply)).toContain(
        "The swap is done, but events was written to right before it",
      );
      expect(yield* p.count("events")).toBe(4);
      expect(yield* p.count("events_old_1")).toBe(5);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "reports a write before the swap of an empty table to a user with a filter",
    () =>
      Effect.gen(function* () {
        const p = yield* project({ rows: "" });
        const url = yield* userWith(p, hidesOld);
        const slow = yield* hold(url, (sql) => /^\s*EXCHANGE/.test(sql));
        const { confirmation } = yield* p.cmd(["migrate", "plan"]);
        const apply = start(p, slow.url, [
          "migrate",
          "apply",
          "--confirm",
          confirmation,
        ]);
        yield* slow.waiting;
        yield* p.command("INSERT INTO events VALUES (9, '2026-01-01', 'late')");
        slow.release();
        expect(yield* Effect.promise(() => apply)).toContain(
          "The swap is done, but events was written to right before it",
        );
      }),
  );

  it.effect.skipIf(!createUsers)(
    "reports a late write to a user with a filter who only runs the rename",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        yield* p.rebuild("run", paused);
        const net = yield* faulty(p.url, {
          match: (r) => STARTED.test(r.sql) && r.sql.includes("#00000004"),
          fault: { status: 503, body: "Service Unavailable" },
        });
        yield* p.apply(net.url, /./);
        expect(net.sent(/^\s*EXCHANGE/)).toHaveLength(1);
        // The old table until the rename.
        yield* p.command(
          "INSERT INTO events_new VALUES (9, '2026-01-01', 'late')",
        );
        yield* p.apply(
          yield* userWith(p, hidesOld),
          /events was written to right before it/,
        );
      }),
  );

  it.effect(
    "splits a table without partitions, and changes its partition key",
    () =>
      Effect.gen(function* () {
        const p = yield* created({
          table: "CREATE TABLE events (id Int64) ENGINE=MergeTree ORDER BY id",
          rows: "INSERT INTO events SELECT number - 1000 FROM numbers(21000000)",
          sql: rebuildSql(
            "(id Int64) ENGINE=MergeTree PARTITION BY intDiv(id, 100000) ORDER BY id",
            "id",
          ),
        });
        expect(
          yield* p.rebuild("run", [...paused, "--batches", "2"]),
        ).toMatchObject({ completed: 2, total: 3 });
        yield* p.rebuild("run", paused);
        yield* p.apply();
        expect(
          yield* p.rows(
            "SELECT toUInt32(count()) AS n, toUInt32(uniqExact(id)) AS u, toInt32(min(id)) AS low FROM events",
          ),
        ).toEqual([{ n: 21000000, u: 21000000, low: -1000 }]);
      }),
  );

  // Each of these would copy wrong rows, or fail after a long time.
  it.effect.each<readonly [string, string | undefined, string, RegExp]>([
    [
      "a Merge table over both names",
      undefined,
      "CREATE TABLE every (id UInt32) ENGINE=Merge(currentDatabase(), '^events')",
      /every uses events/,
    ],
    [
      "a default that older rows compute on every read",
      undefined,
      "",
      /have no stored r/,
    ],
    ["a type that cannot be compared", "JSON", "", /cannot verify yet/],
  ])("refuses %s", ([what, type, extra, message]) =>
    Effect.gen(function* () {
      const later = what.startsWith("a default");
      const p = yield* project({
        table: `CREATE TABLE events (id UInt32${type ? ", j " + type : ""}) ENGINE=MergeTree ORDER BY id`,
        rows: `INSERT INTO events (id) VALUES (1)`,
        sql: later
          ? "ALTER TABLE events ADD COLUMN r UInt32 DEFAULT rand()"
          : rebuildSql(
              `(id UInt32${type ? ", j " + type : ""}) ENGINE=MergeTree ORDER BY (id, id + 1)`,
              type ? "id, j" : "id",
            ),
      });
      if (later) {
        yield* p.apply();
        yield* p.addMigration(
          "again",
          rebuildSql(
            "(id UInt32, r UInt32 DEFAULT rand()) ENGINE=MergeTree ORDER BY (id, r)",
            "id, r",
          ),
        );
      }
      if (extra) yield* p.command(extra);
      // Before apply creates anything.
      yield* p.cmd(["migrate", "apply"], message);
      expect(yield* p.uuid("events_new")).toBeUndefined();
      if (later) {
        yield* p.command(
          "ALTER TABLE events MATERIALIZE COLUMN r SETTINGS mutations_sync = 1",
        );
        yield* p.cmd(["migrate", "apply"], /holds 1 rows/);
        yield* p.finish(1);
      }
    }),
  );
  // The table was written while the server ran in New York, and now runs in UTC.
  const zoned = Effect.fn(function* (
    storage: string,
    rows: number,
    index = "",
  ) {
    const columns = "id UInt32, ts DateTime";
    const p = yield* project({
      table: `CREATE TABLE events (${columns}${index}) ENGINE=MergeTree ${storage}`,
      rows: "",
      sql: rebuildSql(`(${columns}) ENGINE=MergeTree ORDER BY id`, "id, ts"),
    });
    yield* reload(p.url, "events", "America/New_York");
    // One part, so that no merge computes the days again.
    yield* p.command(
      `INSERT INTO events SELECT number, toDateTime('2025-01-01 00:00:00', 'UTC') + number % 14400 FROM numbers(${rows})
       SETTINGS max_block_size = ${rows}, max_insert_block_size = ${rows}, min_insert_block_size_rows = ${rows}, min_insert_block_size_bytes = 0, max_threads = 1`,
    );
    yield* reload(p.url, "events", "UTC");
    yield* p.cmd(["migrate", "apply"], /1 statements applied/);
    return p;
  });

  // More rows than one batch holds, so that the batches filter by ts.
  it.effect("copies rows that an index has under an older day", () =>
    Effect.gen(function* () {
      const rows = 10_000_001;
      const p = yield* zoned(
        "ORDER BY ts",
        rows,
        ", INDEX x toDate(ts) TYPE minmax GRANULARITY 1",
      );
      expect(yield* p.rebuild("run", paused)).toMatchObject({
        state: "verified",
        total: 2,
      });
      expect(yield* p.count("events_new")).toBe(rows);
    }),
  );

  // The final check reads both tables without a filter, and nothing that was
  // stored or remembered earlier answers it.
  it.effect("compares all rows whatever ClickHouse remembers", () =>
    Effect.gen(function* () {
      const p = yield* zoned("ORDER BY toDate(ts)", 1000);
      const server = yield* proxy(p.url);
      yield* p.rebuild("run", paused, undefined, server.url);
      const final = server.sent(/sipHash128/).at(-1)!;
      expect(final.sql.match(/ WHERE 1\)/g)).toHaveLength(2);
      for (const { params } of server.sent(
        /sipHash128|^INSERT INTO events_new/,
      ))
        for (const setting of [
          "use_query_condition_cache",
          "optimize_use_projections",
          // No effect yet: a rebuild accepts only plain MergeTree tables.
          "final",
          "ignore_cold_parts_seconds",
          "parallel_replicas_count",
          "optimize_using_constraints",
        ])
          expect(params.get(setting)).toBe("0");
      expect(yield* p.count("events_new")).toBe(1000);
    }),
  );

  it.effect("keeps the values of a default that older rows do not store", () =>
    Effect.gen(function* () {
      const p = yield* project({
        sql: "ALTER TABLE events ADD COLUMN twice UInt32 DEFAULT id * 2",
      });
      yield* p.apply();
      yield* p.addMigration(
        "again",
        rebuildSql(
          "(id UInt32, day Date, v String, twice UInt32 DEFAULT id * 2) ENGINE=MergeTree ORDER BY (v, id)",
          "id, day, v, twice",
        ),
      );
      yield* p.cmd(["migrate", "apply"], waiting);
      yield* p.finish();
    }),
  );
  it.effect.skipIf(!createUsers)(
    "needs to see row policies, and refuses one",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const user = yield* role(p.url, [
          `SELECT, INSERT, CREATE TABLE, DROP TABLE ON ${p.database}.*`,
          "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
          "SELECT ON system.*",
        ]);
        const run = (failure: RegExp) =>
          p.rebuild("run", paused, failure, user.url);
        yield* p.command(
          `CREATE ROW POLICY hidden ON ${p.database}.events USING id > 1 TO ${user.name}`,
        );
        yield* run(/Cannot see whether events has a row policy/);
        yield* p.command(
          `GRANT SHOW ROW POLICIES ON ${p.database}.* TO ${user.name}`,
        );
        yield* run(/Row policy hidden/);
        yield* p.command(`DROP ROW POLICY hidden ON ${p.database}.events`);
        yield* p.rebuild("run", paused, undefined, user.url);
      }),
  );
  it.effect.each([
    ["this database", false],
    ["another database", true],
  ] as const)("waits for a running insert from %s", ([, elsewhere]) =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.command(
        "CREATE TABLE staging_backfills ENGINE=Memory AS SELECT number FROM numbers(60)",
      );
      const url = new URL(p.url);
      if (elsewhere) url.pathname = "/default";
      const at = elsewhere ? p.database + "." : "";
      const other = yield* connect(url.href);
      const running = other
        .command({
          query: `INSERT INTO ${at}events SELECT 1, '2026-01-01', toString(sleepEachRow(1)) FROM ${at}staging_backfills WHERE 0 = sleepEachRow(1) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0`,
          query_id: p.database + "-slow",
        })
        .catch(() => {});
      yield* p
        .rows(
          `SELECT 1 FROM system.processes WHERE query_id = '${p.database}-slow'`,
        )
        .pipe(
          Effect.repeat({
            until: (rows) => rows.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
      yield* p.rebuild("run", paused, /still running or queued/);
      yield* p.command(`KILL QUERY WHERE query_id = '${p.database}-slow' SYNC`);
      yield* Effect.promise(() => running);
    }),
  );
  it.effect("waits for a mutation", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.command("SYSTEM STOP MERGES events");
      yield* p.command("ALTER TABLE events UPDATE v = 'x' WHERE id = 1");
      yield* p.rebuild("run", paused, /mutation of events is still running/);
      yield* p.command("SYSTEM START MERGES events");
      yield* p.command(
        "ALTER TABLE events UPDATE v = 'y' WHERE id = 1 SETTINGS mutations_sync = 1",
      );
      yield* p.finish();
    }),
  );

  it.effect("asks for the old name of a renamed migration", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      const moved = p.rebuilds.replace("rebuild", "layout");
      yield* Effect.promise(() =>
        rename(join(p.migrations, p.rebuilds), join(p.migrations, moved)),
      );
      yield* p.rebuild(
        "run",
        paused,
        new RegExp(p.rebuilds + ".*Restore it under this name"),
      );
      yield* p.cmd(["migrate", "apply"], /History differs/);
      yield* Effect.promise(() =>
        rename(join(p.migrations, moved), join(p.migrations, p.rebuilds)),
      );
      yield* p.cmd(["migrate", "rebase", p.rebuilds], /./);
      yield* p.finish();
    }),
  );

  it.effect("does not say that writes are safe in an older checkout", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.finish();
      yield* p.rebuild("status", [], /This rebuild is done/);
      const second = yield* p.addMigration(
        "second",
        rebuildSql().replace("events_old_1", "events_old_2"),
      );
      const [here, away] = [
        join(p.migrations, second),
        join(p.cwd, "newer-checkout"),
      ];
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
      yield* Effect.promise(() => rename(here, away));
      yield* p.rebuild("status", [], /History differs/);
      yield* Effect.promise(() => rename(away, here));
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      yield* Effect.promise(() => rename(here, away));
      yield* p.rebuild(
        "status",
        [],
        new RegExp(second + ".*not in this checkout"),
      );
      // Another branch has something else under the same name.
      yield* Effect.promise(async () => {
        await cp(away, here, { recursive: true });
        await writeFile(
          join(here, "migration.sql"),
          "DROP TABLE events_old_1;\nCREATE TABLE u (id UInt8) ENGINE=MergeTree ORDER BY id",
        );
      });
      yield* p.rebuild("status", [], /History differs/);
      yield* Effect.promise(async () => {
        await rm(here, { recursive: true });
        await rename(away, here);
      });
      yield* p.rebuild("run", paused);
      yield* p.apply();
      expect(yield* p.count("events_old_2")).toBe(4);
    }),
  );

  it.effect("continues after an insert whose answer was lost", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, {
        match: COPY,
        fault: "loseResponse",
        once: true,
      });
      yield* p.rebuild("run", paused, /Unknown outcome for batch 0/, net.url);
      yield* p.rebuild("run", paused, /rebuild resolve events/);
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.rebuild("resolve");
      yield* p.rebuild("resolve", [], /No insert has an unknown outcome/);
      yield* p.finish();
      expect(net.sent(COPY)).toHaveLength(1);
    }),
  );

  it.effect("restarts after an insert that failed on the server", () =>
    Effect.gen(function* () {
      const definition = (key: string) =>
        `(id UInt32, n UInt64) ENGINE=MergeTree ORDER BY ${key}`;
      const p = yield* created({
        table: "CREATE TABLE events " + definition("id"),
        rows: "INSERT INTO events SELECT number, number FROM numbers(1000000)",
        sql: rebuildSql(definition("(n, id)"), "id, n"),
      });
      // Only the copy reads this much.
      const url = new URL(p.url);
      url.searchParams.set("clickhouse_setting_max_rows_to_read", "500000");
      yield* p.rebuild(
        "run",
        paused,
        /Unknown outcome for batch 0.*TOO_MANY_ROWS/,
        url.href,
      );
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.rebuild(
        "resolve",
        [],
        /ended with an error.*rebuild restart events/,
      );
      yield* p.restart(p.url, /nobody recorded the end/);
      yield* p.rebuild("resolve");
      yield* p.restart();
      yield* p.finish(1_000_000);
    }),
  );

  it.effect("continues a copy that version 0.9.0 has started", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      yield* asOldVersion(p);
      const net = yield* proxy(p.url);
      yield* p.rebuild("run", paused, undefined, net.url);
      // Only the batch that was left.
      expect(net.sent(COPY)).toHaveLength(1);
      yield* p.finish();
    }),
  );

  it.effect("settles an insert that version 0.9.0 has sent", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: COPY, fault: "close" });
      yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
      const attempt = yield* asOldVersion(p);
      yield* p.rebuild("resolve", [], /Cannot prove INSERT outcome/);
      const older = yield* connect(p.url);
      yield* Effect.promise(() =>
        older.command({
          query: OLD_COPY,
          query_id: attempt,
          // As 0.9.0 did. Otherwise ClickHouse 26.10 and later queue the insert.
          clickhouse_settings: { async_insert: 0, wait_end_of_query: 1 },
        }),
      );
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.rebuild("resolve");
      yield* p.finish();
    }),
  );

  it.effect.each<readonly [string, string]>([
    ["the error", "INSERT INTO events_new (nothing) SELECT 1"],
    ["the success", "INSERT INTO events_new SELECT * FROM events WHERE 0"],
  ])("does not take %s of another query for the insert", ([, query]) =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: COPY, fault: "close" });
      yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
      const other = yield* connect(p.url);
      yield* Effect.promise(() =>
        other
          .command({
            query,
            query_id: net.requests.find((r) => r.fault)!.queryId!,
          })
          .catch(() => {}),
      );
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.rebuild("resolve", [], /Cannot prove INSERT outcome/);
    }),
  );
});
