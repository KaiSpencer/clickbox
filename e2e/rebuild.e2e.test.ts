import { cp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClickHouseSettings } from "@clickhouse/client";
import { Effect, Option, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { reload } from "./backfill-jobs.ts";
import { clickboxJson } from "./fixtures.ts";
import { hold, start, STARTED } from "./hold.ts";
import { proxy, type Rule } from "./proxy.ts";
import { connect, createUsers, fixture, role, serverTests } from "./server.ts";

// A copy that is wrong, or that writes after the swap, loses or repeats rows. So
// every case compares both tables, and how often each insert was sent.
const COPY = /^\s*INSERT INTO events_new /;
const ASIDE = /^RENAME TABLE events_new TO events_new_drop_/;
const DROP = /^DROP TABLE events_new/;
const CREATE = /^\s*CREATE TABLE events_new/;
const CLOSED = /"path":"rebuild:[^"]*\/closed"/;
const IDENTITY = /"phase":"identity"/;
const paused = ["--ingestion-paused"];
const rebuildSql = (
  definition = "(id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY (v, id)",
  columns = "id, day, v",
  computed = "",
) =>
  [
    "CREATE TABLE events_new " + definition,
    `INSERT INTO events_new (${columns}) ${computed}SELECT ${columns} FROM events`,
    "EXCHANGE TABLES events AND events_new",
    "RENAME TABLE events_new TO events_old_1",
  ].join(";\n");

// events holds four rows in two partitions.
const project = Effect.fn("Rebuild.project")(function* (
  options: {
    table?: string;
    rows?: string;
    before?: string;
    sql?: string;
  } = {},
) {
  const p = yield* fixture;
  yield* p.addMigration(
    "days",
    "DROP TABLE events;\n" +
      (options.table ??
        "CREATE TABLE events (id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY id"),
  );
  const at =
    (url: string) =>
    (args: string[], failure?: RegExp): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.cwd) as any;
  const cmd = at(p.url);
  const apply = (url = p.url, failure?: RegExp) =>
    Effect.gen(function* () {
      const { confirmation } = yield* cmd(["migrate", "plan"]);
      return yield* at(url)(
        [
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ],
        failure,
      );
    });
  yield* apply();
  if (options.rows !== "")
    yield* p.command(
      options.rows ??
        "INSERT INTO events SELECT number, toDate('2026-01-01') + number % 2, toString(number) FROM numbers(4)",
    );
  if (options.before) {
    yield* p.addMigration("before", options.before);
    yield* apply();
  }
  const rebuilds = yield* p.addMigration(
    "rebuild",
    options.sql ?? rebuildSql(),
  );
  const count = (table: string) =>
    Effect.map(
      p.rows(`SELECT toUInt32(count()) AS n FROM ${table}`),
      (rows) => (rows as { n: number }[])[0]!.n,
    );
  const uuid = (table: string) =>
    Effect.map(
      p.rows(
        `SELECT toString(uuid) AS u FROM system.tables WHERE database=currentDatabase() AND name='${table}'`,
      ),
      (rows) => (rows as { u: string }[])[0]?.u,
    );
  const rebuild = (
    action: string,
    args: string[] = [],
    failure?: RegExp,
    url = p.url,
  ) => at(url)(["rebuild", action, "events", ...args], failure);
  return {
    ...p,
    rebuilds,
    at,
    cmd,
    apply,
    count,
    uuid,
    rebuild,
    // The user says that a restart without an end is not running any more.
    settle: Effect.gen(function* () {
      const { confirmation } = yield* rebuild("resolve");
      yield* rebuild("resolve", ["--confirm", confirmation]);
    }),
    // Give up the copy, with the approval that the first call asks for.
    restart: (url = p.url, failure?: RegExp) =>
      Effect.gen(function* () {
        const { confirmation } = yield* rebuild("restart");
        return yield* rebuild(
          "restart",
          ["--confirm", confirmation],
          failure,
          url,
        );
      }),
    // The rest of a rebuild. No row may be lost or there twice.
    finish: (rows = 4) =>
      Effect.gen(function* () {
        yield* rebuild("run", paused);
        yield* apply();
        expect(yield* count("events")).toBe(rows);
        expect(yield* count("events_old_1")).toBe(rows);
        expect(
          yield* p.rows(
            "SELECT * FROM events EXCEPT SELECT * FROM events_old_1",
          ),
        ).toEqual([]);
        expect(yield* cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
        expect(yield* cmd(["schema", "diff"])).toMatchObject({ changes: [] });
      }),
    jobs: Effect.map(
      p.rows(
        `SELECT path, phase FROM ${p.backfills} WHERE database_name=currentDatabase() ORDER BY path, phase`,
      ),
      (rows) => rows as { path: string; phase: string }[],
    ),
  };
});
const waiting =
  /holds 4 rows .*rebuild run events --ingestion-paused.*Keep writes to events paused/s;
// apply creates the new table and stops at the copy.
const created = (options?: Parameters<typeof project>[0]) =>
  Effect.tap(project(options), (p) =>
    Effect.gen(function* () {
      yield* p.cmd(["migrate", "apply"], /1 statements applied/);
    }),
  );
// A deploying user whose settings can hide something without an error.
const userWith = (p: { url: string; database: string }, settings: string) =>
  Effect.gen(function* () {
    const user = yield* role(p.url, [
      `ALL ON ${p.database}.*`,
      "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
      "SELECT ON system.*",
    ]);
    const admin = yield* connect(p.url);
    yield* Effect.promise(() =>
      admin.command({ query: `ALTER USER ${user.name} SETTINGS ${settings}` }),
    );
    return user.url;
  });
// Hides the parts of events_old_1.
const hidesOld =
  "additional_table_filters = '{\\'system.parts\\':\\'length(table) != 12\\'}'";
const faulty = (url: string, ...rules: Rule[]) => proxy(url, { rules });
// Runs each of these right before the first request that matches it, in this order.
const before = <R>(
  url: string,
  ...events: (readonly [RegExp, Effect.Effect<unknown, unknown, R>])[]
) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    let next = 0;
    return yield* faulty(
      url,
      ...events.map(([match, run], i) => ({
        match: ({ sql }: { sql: string }) =>
          next === i && match.test(sql) && !!++next,
        fault: {
          holdRequest: () => Effect.runPromiseWith(context)(Effect.orDie(run)),
        },
      })),
    );
  });
const LOOK = /apply_deleted_mask = 0/;
// What the published version 0.9.0 sent for the first batch of `project`, and
// the first part of the digest that it recorded. Do not generate these again.
const OLD_COPY =
  "INSERT INTO events_new (`id`, `day`, `v`) SELECT `id`, `day`, `v` FROM events WHERE _partition_id = '20260101' SETTINGS insert_allow_materialized_columns = 1, max_partitions_per_insert_block = 0, insert_deduplicate = 0, use_skip_indexes = 0";
const OLD_HASH = "650b82c68d23fe7d";
const OLD_DIGEST =
  "874a42e413d99cce80ed0ff7876608eff8a2e2742c5ebd0ac1f9a1667297d7fa";
// Turns the journal of a copy with one insert into the one that 0.9.0 wrote, and
// returns the ID of that insert.
const asOldVersion = Effect.fn("Rebuild.asOldVersion")(function* (
  p: Effect.Success<ReturnType<typeof project>>,
) {
  const inserts = `path LIKE '%/v2/insert/%' AND NOT endsWith(attempt, ':${OLD_HASH}')`;
  yield* p.command(
    `INSERT INTO ${p.backfills} SELECT * REPLACE (concat(splitByChar(':', attempt)[1], ':${OLD_HASH}') AS attempt) FROM (SELECT * FROM ${p.backfills} WHERE ${inserts})`,
  );
  yield* p.command(
    `ALTER TABLE ${p.backfills} DELETE WHERE ${inserts}, UPDATE digest = concat('${OLD_DIGEST}', substring(digest, 65)) WHERE 1 SETTINGS mutations_sync = 1`,
  );
  const rows = (yield* p.rows(
    `SELECT DISTINCT attempt FROM ${p.backfills} WHERE path LIKE '%/v2/insert/0'`,
  )) as { attempt: string }[];
  expect(rows).toEqual([
    { attempt: expect.stringMatching(new RegExp(`^[^:]+:${OLD_HASH}$`)) },
  ]);
  return rows[0]!.attempt;
});
const JOURNAL_LOOK = /_backfills\) AS visible/;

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
      yield* p.restart();
      yield* p.finish(1_000_000);
    }),
  );

  it.effect.each([
    ["never arrived", "close"],
    ["has written its rows", "loseResponse"],
  ] as const)(
    "restarts without proof from the query log after an insert that %s",
    ([, fault]) =>
      Effect.gen(function* () {
        const p = yield* created();
        const net = yield* faulty(p.url, { match: COPY, fault });
        yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
        const [{ attempt }] = (yield* p.rows(
          `SELECT attempt FROM ${p.backfills} WHERE path LIKE '%/v2/insert/0'`,
        )) as [{ attempt: string }];
        if (fault === "close")
          yield* p.rebuild(
            "resolve",
            [],
            /Cannot prove INSERT outcome.*no record of it, run clickbox rebuild restart events/,
          );
        expect(yield* p.rebuild("status")).toMatchObject({
          reason: expect.stringMatching(/rebuild resolve.*rebuild restart/),
        });
        const old = yield* p.uuid("events_new");
        const asked = yield* p.rebuild("restart");
        expect(asked).toMatchObject({
          state: "confirm",
          next: expect.stringMatching(
            /outcome of an earlier insert is unknown \(batch 0\).*not sent again.*only go into the table that is dropped/,
          ),
        });
        expect(yield* p.uuid("events_new")).toBe(old);
        yield* p.rebuild("restart", ["--confirm", asked.confirmation]);
        expect(yield* p.count("events_new")).toBe(0);
        // Nobody claims to know how it ended.
        expect(
          yield* p.rows(
            `SELECT phase FROM ${p.backfills} WHERE attempt = '${attempt}'`,
          ),
        ).toEqual([{ phase: "started" }]);
        yield* p.finish();
        expect(net.requests.filter((r) => COPY.test(r.sql))).toHaveLength(1);
      }),
  );

  it.effect("does not restart while such an insert still runs", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: COPY, fault: "close" });
      yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
      const id = net.requests.find((r) => r.fault)!.queryId!;
      yield* p.command(
        "CREATE TABLE other (n UInt8) ENGINE=MergeTree ORDER BY n",
      );
      const other = yield* connect(p.url);
      const running = other
        .command({
          query:
            "INSERT INTO other SELECT sleepEachRow(1) FROM numbers(60) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0",
          query_id: id,
        })
        .catch(() => {});
      yield* p
        .rows(`SELECT 1 FROM system.processes WHERE query_id = '${id}'`)
        .pipe(
          Effect.repeat({
            until: (rows) => rows.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
      yield* p.rebuild("restart", [], /still running/);
      yield* p.command(`KILL QUERY WHERE query_id = '${id}' SYNC`);
      yield* Effect.promise(() => running);
      yield* p.command("DROP TABLE other");
      yield* p.restart();
      yield* p.finish();
    }),
  );

  // The statement itself must fail, whatever the journal says.
  it.effect.skipIf(!createUsers)(
    "sends an insert that writes only to the table it was made for",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const net = yield* faulty(p.url, { match: COPY, fault: "close" });
        yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
        const { sql } = net.requests.find((r) => r.fault)!;
        const uuid = (yield* p.uuid("events_new"))!;
        expect(sql).toContain(uuid);
        const user = yield* role(p.url, [
          `ALL ON ${p.database}.*`,
          "SELECT ON system.*",
        ]);
        const refused = Effect.fn(function* (
          query: string,
          settings: ClickHouseSettings = {},
          url = p.url,
        ) {
          const client = yield* connect(url);
          const error = yield* Effect.promise(() =>
            client.command({ query, clickhouse_settings: settings }).then(
              () => "nothing",
              (error) => String(error),
            ),
          );
          expect(error, query).toContain("is not the table that this copy");
          expect(yield* p.count("events_new")).toBe(0);
        });
        const other = sql.replace(uuid, crypto.randomUUID());
        for (const settings of [
          {},
          { empty_result_for_aggregation_by_empty_set: 1 },
          { enable_analyzer: 0 },
          { enable_scalar_subquery_optimization: 0 },
        ] as ClickHouseSettings[])
          yield* refused(other, settings);
        yield* refused(sql.replace(uuid, ""));
        // An account that cannot see the table.
        const policy = "p_" + user.name;
        const admin = yield* connect(p.url);
        yield* Effect.acquireRelease(
          p.command(
            `CREATE ROW POLICY ${policy} ON system.tables FOR SELECT USING NOT (database = '${p.database}' AND name = 'events_new') TO ${user.name}`,
          ),
          () =>
            Effect.promise(() =>
              admin
                .command({
                  query: `DROP ROW POLICY IF EXISTS ${policy} ON system.tables`,
                })
                .catch(() => {}),
            ),
        );
        yield* refused(sql, {}, user.url);
        // Nor one that reads no rows.
        yield* p.command("TRUNCATE TABLE events");
        yield* refused(other);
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

  // `begin` applies the rebuild up to its copy.
  const beforeRebuild = Effect.gen(function* () {
    const p = yield* project();
    const job = (name: string, destination = name + "_ids") =>
      Effect.gen(function* () {
        const dir = join(p.dir, "backfills", name);
        yield* p.fs.makeDirectory(dir, { recursive: true });
        yield* p.fs.writeFileString(
          join(dir, "backfill.json"),
          JSON.stringify({
            source: "events",
            destination,
            from: 0,
            to: 4,
            batchSize: 2,
          }),
        );
        yield* p.fs.writeFileString(
          join(dir, "backfill.sql"),
          `INSERT INTO ${destination} SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}`,
        );
        yield* p.fs.writeFileString(
          join(dir, "verify.sql"),
          `SELECT (SELECT count() FROM ${destination} WHERE id >= {from:UInt64} AND id < {to:UInt64}) = (SELECT count() FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}) AS ok`,
        );
        return (args: string[] = [], failure?: RegExp, url = p.url) =>
          p.at(url)(["backfill", "run", name, ...paused, ...args], failure);
      });
    // A job that also records the time zone of its days.
    const days = Effect.gen(function* () {
      const backfill = yield* job("one");
      const where = "toDate(ts) >= {from:Date} AND toDate(ts) < {to:Date}";
      for (const [file, text] of [
        [
          "backfill.json",
          JSON.stringify({
            version: 2,
            source: "sales",
            destination: "days",
            strategy: "range",
            range: {
              column: "ts",
              type: "Date",
              toDate: true,
              from: "2026-01-01",
              to: "2026-01-03",
            },
            batchSize: { unit: "day", count: 1 },
          }),
        ],
        [
          "backfill.sql",
          `INSERT INTO days SELECT toDate(ts) AS day FROM sales WHERE ${where}`,
        ],
        [
          "verify.sql",
          `SELECT (SELECT count() FROM days WHERE day >= {from:Date} AND day < {to:Date}) = (SELECT count() FROM sales WHERE ${where}) AS ok`,
        ],
      ] as const)
        yield* p.fs.writeFileString(join(p.dir, "backfills/one", file), text);
      return backfill;
    });
    // The tables of the jobs come first, in a migration of their own.
    const rest = join(p.migrations, p.rebuilds);
    const sql = yield* p.fs.readFileString(join(rest, "migration.sql"));
    yield* p.fs.remove(rest, { recursive: true });
    yield* p.addMigration(
      "ids",
      "CREATE TABLE one_ids (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE two_ids (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE sales (ts DateTime) ENGINE=MergeTree ORDER BY ts;\nCREATE TABLE days (day Date) ENGINE=MergeTree ORDER BY day",
    );
    yield* p.apply();
    const begin = Effect.gen(function* () {
      yield* p.addMigration("rebuild", sql.replace(/;\s*$/, ""));
      yield* p.cmd(["migrate", "apply"], waiting);
    });
    return { p, job, days, begin };
  });
  const withJobs = Effect.tap(beforeRebuild, ({ begin }) => begin);

  it.effect("does not take a table that is in the way for the copy", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.command(
        "CREATE TABLE events_new ENGINE=MergeTree ORDER BY id AS SELECT id FROM events",
      );
      const answer = yield* Effect.flip(p.cmd(["migrate", "apply"]));
      expect(String(answer)).toMatch(/events_new/);
      expect(String(answer)).not.toMatch(/rebuild restart/);
      expect(yield* p.count("events_new")).toBe(4);
    }),
  );
  it.effect.each(["run", "resume", "reverify"])(
    "finishes with a backfill whose %s it interrupts",
    (action) =>
      Effect.gen(function* () {
        const { p, job, begin } = yield* beforeRebuild;
        const backfill = yield* job("one");
        if (action === "resume") yield* backfill(["--batches", "1"]);
        if (action === "reverify") {
          yield* backfill();
          yield* p.addMigration(
            "more",
            "ALTER TABLE one_ids ADD COLUMN n UInt8",
          );
          yield* p.apply();
        }
        let checked = false;
        const slow = yield* hold(p.url, (sql) => {
          checked ||= /^SELECT[^]*\sAS ok\s*$/.test(sql);
          return checked && sql.includes(` FROM ${p.journal} WHERE project`);
        });
        const command = (name: string) => ["backfill", name, "one", ...paused];
        const done = start(p, slow.url, command(action));
        yield* slow.waiting;
        yield* begin;
        slow.release();
        expect(yield* Effect.promise(() => done)).toContain(
          "A migration ran in the meantime",
        );
        const next = action === "reverify" ? action : "resume";
        expect(yield* p.cmd(command(next))).toMatchObject({
          state: "verified",
        });
        yield* p.finish();
      }),
  );
  it.effect("lets two jobs finish that were both refused at first", () =>
    Effect.gen(function* () {
      const { p, job } = yield* withJobs;
      const backfill = yield* job("one");
      // Without this answer nothing is sent, and both are recorded as failed.
      const refuse = { match: /path IN \(\{batch/, fault: "close" } as const;
      const gate = Promise.withResolvers<void>();
      const arrived = Promise.withResolvers<void>();
      const slow = yield* faulty(
        p.url,
        {
          match: STARTED,
          fault: {
            holdRequest: () => {
              arrived.resolve();
              return gate.promise;
            },
          },
        },
        refuse,
      );
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* Effect.promise(() => arrived.promise);
      const bad = yield* faulty(p.url, refuse);
      yield* backfill([], /not sent/, bad.url);
      gate.resolve();
      expect(yield* Effect.promise(() => run)).toContain("not sent");
      // The copy waits for the backfill, and not the other way round.
      yield* p.rebuild(
        "run",
        paused,
        /Backfill one has started and is not verified/,
      );
      yield* backfill();
      yield* p.finish();
    }),
  );
  it.effect.each(["ids", "days"])(
    "keeps a refused backfill of %s waiting while the copy runs",
    (kind) =>
      Effect.gen(function* () {
        const { p, job, days } = yield* withJobs;
        const backfill = yield* kind === "days" ? days : job("one");
        const gate = Promise.withResolvers<void>();
        const arrived = Promise.withResolvers<void>();
        const slow = yield* faulty(
          p.url,
          {
            match: STARTED,
            fault: {
              holdRequest: () => {
                arrived.resolve();
                return gate.promise;
              },
            },
          },
          // Without this answer nothing is sent.
          { match: /path IN \(\{batch/, fault: "close" },
        );
        const args = ["backfill", "run", "one", ...paused];
        const late = start(p, slow.url, args);
        yield* Effect.promise(() => arrived.promise);
        // The copy cannot see it yet, and starts.
        yield* p.rebuild("run", [...paused, "--batches", "1"]);
        gate.resolve();
        expect(yield* Effect.promise(() => late)).toContain("not sent");
        yield* backfill(
          [],
          /The copy of rebuild .* has started and is not verified/,
        );
        yield* p.rebuild("run", paused);
        yield* backfill();
        yield* p.finish();
      }),
  );
  // A swap and a backfill must never wait for each other.
  it.effect(
    "does not start beside an unfinished backfill, or the other way",
    () =>
      Effect.gen(function* () {
        const { p, job } = yield* withJobs;
        // Only the copy may write to this table, and restart drops it.
        const into = yield* job("into", "events_new");
        yield* into([], /events_new belongs to rebuild/);
        yield* p.fs.remove(join(p.dir, "backfills", "into"), {
          recursive: true,
        });
        const started = yield* job("one");
        const fresh = yield* job("two");
        yield* started(["--batches", "1"]);
        // Before it asks anybody to pause writes, and again after that.
        yield* p.rebuild(
          "run",
          [],
          /Backfill one has started and is not verified/,
        );
        yield* p.rebuild(
          "run",
          paused,
          /Backfill one has started and is not verified/,
        );
        // Without its files, only an approval can say that it is given up.
        const files = join(p.dir, "backfills", "one");
        yield* p.fs.rename(files, files + "_away");
        const answer = yield* p.at(p.url)(["rebuild", "status", "events"]);
        expect(answer.state).toBe("pending");
        const refused = String(yield* Effect.flip(p.rebuild("run", paused)));
        expect(refused).toMatch(/not in this checkout: one/);
        const token = /--confirm (\w+)/.exec(refused)![1]!;
        yield* p.rebuild("run", [...paused, "--confirm", "wrong"], /--confirm/);
        yield* p.rebuild("run", [
          ...paused,
          "--batches",
          "1",
          "--confirm",
          token,
        ]);
        yield* p.fs.rename(files + "_away", files);
        // Both have started, so both can finish. A new job has to wait.
        yield* fresh(
          [],
          /The copy of rebuild \d+_rebuild has started.*rebuild run/,
        );
        yield* started();
        yield* p.finish();
        yield* p.cmd(["backfill", "status", "one"]);
      }),
  );

  // Every step of restart can be the last one. The next one continues.
  it.effect.each<readonly [string, Rule["match"], Rule["fault"]]>([
    ["before the closing record", CLOSED, "close"],
    ["after the closing record", CLOSED, "loseResponse"],
    ["before the old copy is renamed", ASIDE, "close"],
    ["after the old copy is renamed", ASIDE, "loseResponse"],
    ["before the drop", DROP, "close"],
    ["after the drop", DROP, "loseResponse"],
    ["before the new table", CREATE, "close"],
    ["after the new table", CREATE, "loseResponse"],
    ["before its identity is recorded", IDENTITY, "close"],
    ["after its identity is recorded", IDENTITY, "loseResponse"],
  ])("continues a restart that ended %s", ([, match, fault]) =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      const first = yield* p.uuid("events_new");
      const net = yield* faulty(p.url, { match, fault });
      yield* p.restart(net.url, /./);
      expect(net.requests.some((r) => r.fault)).toBe(true);
      expect(yield* p.count("events")).toBe(4);
      const ends = (yield* p.jobs)
        .filter((j) => j.path.endsWith("/restart"))
        .map((j) => j.phase);
      const lost = [ASIDE, DROP, CREATE, IDENTITY].includes(match as RegExp);
      if (lost) expect(ends).toEqual(["started"]);
      else expect(ends).not.toEqual(["started"]);
      if (lost) {
        // Its last statement can still arrive, so nothing goes on by itself.
        yield* p.rebuild("restart", [], /nobody recorded its end.*resolve/);
        yield* p.rebuild(
          "run",
          paused,
          /restart events|nobody recorded its end/,
        );
        yield* p.settle;
      }
      const { state, confirmation } = yield* p.rebuild("restart");
      if (state === "confirm")
        yield* p.rebuild("restart", ["--confirm", confirmation]);
      expect(yield* p.uuid("events_new")).not.toBe(first);
      expect(
        (yield* p.jobs).filter((j) => j.path.endsWith("/closed")).length,
      ).toBeGreaterThan(0);
      // The old copy is gone, wherever the first restart left it.
      expect(
        yield* p.rows(
          "SELECT name FROM system.tables WHERE database=currentDatabase() AND name LIKE 'events_new_drop_%'",
        ),
      ).toEqual([]);
      yield* p.finish();
    }),
  );

  // A user whose results end after 2000 rows without an error, and a journal with
  // more rows than that before those of the copy.
  const limited = (p: Effect.Success<ReturnType<typeof project>>) =>
    Effect.gen(function* () {
      const url = yield* userWith(p, "limit = 2000, max_threads = 1");
      const [row] = (yield* p.rows(
        `SELECT toString(project) AS project FROM ${p.backfills} WHERE database_name=currentDatabase() LIMIT 1`,
      )) as { project: string }[];
      const record = (path: string, phases: string, n = 1) =>
        p.command(
          `INSERT INTO ${p.backfills} (project, database_name, path, digest, attempt, phase) SELECT '${row!.project}', currentDatabase(), '${path}', 'd', toString(number), arrayJoin(${phases}) FROM numbers(${n})`,
        );
      yield* record("rebuild:0:0/v2/insert/0", "['started', 'failed']", 2000);
      return { url, record };
    });
  it.effect.skipIf(!createUsers)(
    "sees an open insert although the results of the user are cut short",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        yield* p.rebuild("run", [...paused, "--batches", "1"]);
        const { url } = yield* limited(p);
        // The start of this insert is the last row.
        const slow = yield* hold(p.url, (sql) => COPY.test(sql));
        const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
        yield* slow.waiting;
        const { next, confirmation } = yield* p.rebuild(
          "restart",
          [],
          undefined,
          url,
        );
        expect(next).toContain("earlier insert is unknown (batch 1)");
        yield* p.rebuild(
          "restart",
          ["--confirm", confirmation],
          undefined,
          url,
        );
        slow.release();
        yield* Effect.promise(() => run);
        yield* p.finish();
      }),
  );
  it.effect.skipIf(!createUsers)(
    "sees a started job before a swap although the results are cut short",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        yield* p.finish();
        yield* p.command("TRUNCATE TABLE events");
        yield* p.addMigration(
          "second",
          rebuildSql().replace("events_old_1", "events_old_2"),
        );
        const { url, record } = yield* limited(p);
        const { confirmation } = yield* p.at(url)(["migrate", "plan"]);
        // The job starts after everything that apply reads before the swap.
        const slow = yield* hold(
          url,
          (sql) => STARTED.test(sql) && sql.includes("#00000003"),
        );
        const apply = start(p, slow.url, [
          "migrate",
          "apply",
          "--confirm",
          confirmation,
        ]);
        yield* slow.waiting;
        yield* record("zzz/0", "['started']");
        slow.release();
        expect(yield* Effect.promise(() => apply)).toMatch(
          /zzz.*This statement was not sent/,
        );
        expect(slow.sent(/^\s*EXCHANGE/)).toHaveLength(0);
        expect(yield* p.uuid("events_old_2")).toBeUndefined();
      }),
  );

  // An insert of version 0.9.0 could write to the next table.
  it.effect("keeps a copy closed until its older insert is settled", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: COPY, fault: "close" });
      yield* p.rebuild("run", paused, /Unknown outcome/, net.url);
      const attempt = yield* asOldVersion(p);
      yield* p.rebuild(
        "resolve",
        [],
        /Cannot prove INSERT outcome(?!.*restart)/,
      );
      const older = yield* connect(p.url);
      yield* Effect.promise(() =>
        older.command({ query: OLD_COPY, query_id: attempt }),
      );
      yield* p.restart(
        p.url,
        /nobody recorded the end of an insert.*rebuild resolve events/,
      );
      yield* p.rebuild("run", paused, /given up/);
      yield* p.cmd(["migrate", "apply"], /given up/);
      // Another swap must wait too: the closing record alone proves nothing.
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.rebuild("resolve");
      yield* p.restart();
      yield* p.finish();
    }),
  );

  // A run that stops for a while must not write into the next table.
  it.effect.each([
    [
      "before its start is recorded",
      (sql: string) => STARTED.test(sql) && /rebuild:/.test(sql),
      0,
    ],
    [
      "between its start and its look at the journal",
      (sql: string, started: boolean) => started && /path IN/.test(sql),
      0,
    ],
    [
      "before the insert reaches the server",
      (sql: string) => COPY.test(sql),
      1,
    ],
  ] as const)(
    "a run that stops %s does not write after a restart",
    ([, match, sent]) =>
      Effect.gen(function* () {
        const p = yield* created();
        const slow = yield* hold(p.url, match);
        const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
        yield* slow.waiting;
        yield* p.restart();
        slow.release();
        const output = yield* Effect.promise(() => run);
        // ClickHouse refuses the one that was already on its way.
        expect(output).toMatch(
          sent ? /Unknown outcome for batch 0/ : /has closed it.*not sent/s,
        );
        expect(slow.sent(COPY)).toHaveLength(sent);
        expect(yield* p.count("events_new")).toBe(0);
        yield* p.finish();
      }),
  );

  it.effect("does not copy a batch twice when two runs start together", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* proxy(p.url);
      const run = ["rebuild", "run", "events", ...paused];
      yield* Effect.promise(() =>
        Promise.all([start(p, net.url, run), start(p, net.url, run)]),
      );
      yield* p.finish();
      expect(net.sent(COPY).length).toBeLessThanOrEqual(2);
    }),
  );

  it.effect("continues before a rename whose name the next rebuild uses", () =>
    Effect.gen(function* () {
      const p = yield* project({
        rows: "",
        before:
          "CREATE TABLE other (n UInt8) ENGINE=MergeTree ORDER BY n;\nINSERT INTO other (n) VALUES (1), (2), (3)",
      });
      const net = yield* faulty(p.url, {
        match: (r) =>
          STARTED.test(r.sql) &&
          r.sql.includes(p.rebuilds + "/migration.sql#00000004"),
        fault: { status: 503, body: "Service Unavailable" },
      });
      yield* p.apply(net.url, /./);
      expect(net.sent(/^RENAME/)).toHaveLength(0);
      yield* p.addMigration(
        "next",
        [
          "CREATE TABLE events_new (n UInt8) ENGINE=MergeTree ORDER BY (n, n + 1)",
          "INSERT INTO events_new (n) SELECT n FROM other",
          "EXCHANGE TABLES other AND events_new",
          "RENAME TABLE events_new TO other_old",
        ].join(";\n"),
      );
      yield* p.apply(p.url, /other holds 3 rows/);
      expect(yield* p.uuid("events_old_1")).toBeDefined();
      yield* p.cmd(["rebuild", "run", "other", ...paused]);
      yield* p.apply();
      expect(yield* p.count("other")).toBe(3);
      expect(yield* p.count("other_old")).toBe(3);
      expect(yield* p.cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
    }),
  );
  it.effect.each([
    ["nothing", false],
    ["a late write", true],
  ] as const)("finds %s after a rename with an unknown outcome", ([, late]) =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const net = yield* faulty(p.url, {
        match: /^\s*RENAME/,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      if (late)
        yield* p.command(
          "INSERT INTO events_old_1 VALUES (9, '2026-01-01', 'late')",
        );
      const attempt = net.sent(/^\s*RENAME/)[0]!.queryId!;
      yield* p.at(late && createUsers ? yield* userWith(p, hidesOld) : p.url)(
        ["migrate", "resolve", attempt],
        late ? /events was written to right before it/ : undefined,
      );
      expect(yield* p.cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
      yield* p.rebuild(
        "status",
        [],
        late
          ? /events_old_1.*has changed since the copy.*keep writes paused/
          : /no changes to it since the copy/,
      );
    }),
  );

  it.effect("applies only what the plan with these settings showed", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.finish();
      // Nothing is pending. Every later answer has no history at all.
      let reads = 0;
      const net = yield* faulty(p.url, {
        match: ({ sql }) =>
          sql.startsWith("SELECT COLUMNS(") &&
          !sql.includes("_backfills") &&
          ++reads > 1,
        fault: { status: 200, body: "" },
      });
      expect(yield* p.at(net.url)(["migrate", "apply"])).toEqual({
        applied: [],
      });
      expect(net.sent(STARTED)).toHaveLength(0);
    }),
  );
  it.effect("stops if an open attempt ends while apply starts", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const net = yield* faulty(p.url, {
        match: CREATE,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      const attempt = net.sent(CREATE)[0]!.queryId!;
      // The first read decides which settings the rest needs.
      let reads = 0;
      const slow = yield* hold(
        p.url,
        (sql) => sql.startsWith("SELECT COLUMNS(") && ++reads === 2,
      );
      const apply = start(p, slow.url, ["migrate", "apply"]);
      const second = yield* Effect.raceFirst(
        Effect.as(slow.waiting, true),
        Effect.as(
          Effect.promise(() => apply),
          false,
        ),
      );
      if (second) {
        yield* p.cmd(["migrate", "resolve", attempt]);
        slow.release();
      }
      expect(yield* Effect.promise(() => apply)).toContain("Unknown outcome");
    }),
  );
  it.effect("does not resolve a new table without recording which it is", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const net = yield* faulty(p.url, {
        match: CREATE,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      const attempt = net.sent(CREATE)[0]!.queryId!;
      // The user cannot see the columns of the journal.
      const hidden = yield* faulty(p.url, {
        match: ({ sql, params }) =>
          sql.includes("FROM system.columns") &&
          [...params.values()].includes(p.journal.split(".").at(-1)!),
        fault: { status: 200, body: "" },
      });
      yield* p.at(hidden.url)(
        ["migrate", "resolve", attempt],
        /needs the UUID of the new table.*Nothing was recorded/,
      );
      yield* p.cmd(["migrate", "resolve", attempt]);
      yield* p.apply(p.url, waiting);
      yield* p.finish();
    }),
  );
  it.effect.each<[string, boolean, RegExp]>([
    ["that the server refused", true, /ClickHouse refused this statement/],
    ["that may not have run", false, /events_new is not empty/],
  ])(
    "does not take the table of somebody else after a CREATE %s",
    ([, sent, message]) =>
      Effect.gen(function* () {
        const p = yield* project();
        yield* p.command(
          "CREATE TABLE other (id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY (v, id)",
        );
        if (!sent)
          yield* p.command("INSERT INTO other VALUES (9, '2026-01-01', 'x')");
        const net = yield* before(p.url, [
          CREATE,
          p.command("RENAME TABLE other TO events_new"),
        ]);
        const lost = yield* faulty(p.url, { match: CREATE, fault: "close" });
        const uuid = yield* p.uuid("other");
        if (sent) yield* p.apply(net.url, /Unknown outcome/);
        else {
          yield* p.apply(lost.url, /Unknown outcome/);
          yield* p.command("RENAME TABLE other TO events_new");
        }
        const [{ attempt }] = (yield* p.rows(
          `SELECT attempt FROM ${p.journal} WHERE database_name=currentDatabase() AND phase='started' ORDER BY recorded_at DESC LIMIT 1`,
        )) as [{ attempt: string }];
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        yield* p.cmd(["migrate", "resolve", attempt], message);
        yield* p.rebuild("restart", [], /Unknown outcome/);
        expect(yield* p.uuid("events_new")).toBe(uuid);
        // That table can go back to its owner.
        yield* p.command("RENAME TABLE events_new TO other");
        if (sent) {
          yield* p.cmd(["migrate", "resolve", attempt]);
          yield* p.command("RENAME TABLE other TO archive");
          yield* p.cmd(["migrate", "apply"], waiting);
          expect(yield* p.uuid("archive")).toBe(uuid);
          expect(yield* p.uuid("events_new")).not.toBe(uuid);
        }
      }),
  );
  it.effect.each([
    ["does not take a journal that it cannot see for a new one", "TRUNCATE"],
    ["does not create a table for a new journal that it cannot see", "DROP"],
  ])("%s", ([, clear]) =>
    Effect.gen(function* () {
      const p = yield* project();
      // Another project made the journal, and this one deploys for the first time.
      yield* p.command("DROP TABLE events SYNC");
      yield* p.command(`${clear} TABLE ${p.journal}`);
      const net = yield* faulty(p.url, {
        match: ({ sql, params }) =>
          sql.includes("FROM system.columns") &&
          [...params.values()].includes(p.journal.split(".").at(-1)!),
        fault: { status: 200, body: "" },
      });
      yield* p.apply(net.url, /needs the UUID of the new table/);
      expect(yield* p.uuid("events_new")).toBeUndefined();
    }),
  );
  it.effect.skipIf(!createUsers)(
    "does not write to the next copy if it cannot see that its own is closed",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const url = yield* userWith(p, "max_threads = 2");
        // Hides nothing until there is such a row.
        yield* p.command(
          `CREATE ROW POLICY hide ON ${p.backfills} USING NOT endsWith(path, '/closed') TO ${new URL(url).username}`,
        );
        let starts = 0;
        const slow = yield* hold(
          url,
          (sql) => STARTED.test(sql) && ++starts === 2,
        );
        const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
        yield* slow.waiting;
        yield* p.restart();
        yield* p.rebuild("run", paused);
        slow.release();
        expect(yield* Effect.promise(() => run)).toContain("not sent");
        expect(slow.sent(COPY)).toHaveLength(1);
        yield* p.command(`DROP ROW POLICY hide ON ${p.backfills}`);
        yield* p.finish();
      }),
  );
  it.effect.skipIf(!createUsers)(
    "finds a row policy that came during the copy",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const url = yield* userWith(p, "max_threads = 2");
        const policy = `hide ON ${p.database}.events`;
        const slow = yield* hold(url, (sql) => COPY.test(sql));
        const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
        yield* slow.waiting;
        yield* p.command(
          `CREATE ROW POLICY ${policy} USING id < 2 TO ${new URL(url).username}`,
        );
        slow.release();
        expect(yield* Effect.promise(() => run)).toContain(
          "cannot read all rows",
        );
        yield* p.command(`DROP ROW POLICY ${policy}`);
        yield* p.rebuild("run", paused, /do not have the same rows/);
        yield* p.restart();
        yield* p.finish();
      }),
  );
  it.effect.skipIf(!createUsers)(
    "finds a row policy that came after the copy",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const url = yield* userWith(p, "max_threads = 2");
        yield* p.rebuild("run", paused);
        yield* p.command(
          `CREATE ROW POLICY hide ON ${p.database}.events_new USING id < 2 TO ${new URL(url).username}`,
        );
        yield* p.apply(url, /cannot read all rows/);
        expect(yield* p.uuid("events_old_1")).toBeUndefined();
        yield* p.command(`DROP ROW POLICY hide ON ${p.database}.events_new`);
        yield* p.apply();
        expect(yield* p.count("events")).toBe(4);
      }),
  );
  // The copy misses rows of a day that the policy hides, and the comparison does too.
  it.effect.each<[string, boolean]>(
    createUsers
      ? [
          ["comes back for", true],
          ["is gone after", false],
        ]
      : [],
  )("finds a row policy that %s the comparison of a run", ([, back]) =>
    Effect.gen(function* () {
      const p = yield* created();
      const url = yield* userWith(p, "max_threads = 2");
      const policy = `hide ON ${p.database}.events`;
      const hide = p.command(
        `CREATE ROW POLICY ${policy} USING id < 2 TO ${new URL(url).username}`,
      );
      const show = p.command(`DROP ROW POLICY ${policy}`);
      const whole = /reinterpretAsUInt128(?!.*WHERE)/s;
      const net = yield* before(
        url,
        [COPY, hide],
        ...(back
          ? ([
              [LOOK, show],
              [/reinterpretAsUInt128/, hide],
            ] as const)
          : ([
              [whole, Effect.void],
              [LOOK, show],
            ] as const)),
      );
      yield* p.rebuild("run", paused, /cannot read all rows/, net.url);
      expect((yield* p.jobs).some((j) => j.path.endsWith("/verified"))).toBe(
        false,
      );
    }),
  );
  it.effect.each<[string, boolean]>(
    createUsers
      ? [
          ["comes for", true],
          ["is gone after", false],
        ]
      : [],
  )("finds a row policy that %s the comparison of a swap", ([, comes]) =>
    Effect.gen(function* () {
      const p = yield* created({
        sql: rebuildSql(
          "(id UInt32, day Date, v String) ENGINE=MergeTree ORDER BY (v, id)",
        ),
      });
      const url = yield* userWith(p, "max_threads = 2");
      yield* p.command("SYSTEM STOP MERGES events_new");
      yield* p.rebuild("run", paused);
      const policy = `hide ON ${p.database}.events`;
      const hide = p.command(
        `CREATE ROW POLICY ${policy} USING day > '2026-01-01' TO ${new URL(url).username}`,
      );
      const show = p.command(`DROP ROW POLICY ${policy}`);
      // The policy hides the same rows of the other table.
      yield* p.command("ALTER TABLE events_new DROP PART 'all_1_1_0'");
      const count =
        /count\(\) FROM events\) = \(SELECT count\(\) FROM events_new/;
      if (!comes) yield* hide;
      const net = yield* before(
        url,
        ...(comes
          ? ([[count, hide]] as const)
          : ([
              [count, Effect.void],
              [LOOK, show],
            ] as const)),
      );
      yield* p.apply(net.url, /cannot read all rows/);
      expect(yield* p.uuid("events_old_1")).toBeUndefined();
    }),
  );
  it.effect.each<[string, boolean]>(
    createUsers
      ? [
          ["comes for", true],
          ["is gone after", false],
        ]
      : [],
  )("finds a policy on its journal that %s the read", ([, comes]) =>
    Effect.gen(function* () {
      const p = yield* created();
      const url = yield* userWith(p, "max_threads = 2");
      const policy = `hide ON ${p.backfills}`;
      const hide = p.command(
        `CREATE ROW POLICY ${policy} USING NOT endsWith(path, '/closed') TO ${new URL(url).username}`,
      );
      const show = p.command(`DROP ROW POLICY ${policy}`);
      const next = Effect.andThen(p.restart(), p.rebuild("run", paused));
      const read = /path IN \(/;
      const net = yield* before(
        url,
        [STARTED, Effect.void],
        [STARTED, comes ? next : Effect.andThen(next, hide)],
        ...(comes
          ? ([[read, hide]] as const)
          : ([
              [read, Effect.void],
              [JOURNAL_LOOK, show],
            ] as const)),
      );
      const run = start(p, net.url, ["rebuild", "run", "events", ...paused]);
      expect(yield* Effect.promise(() => run)).toContain("not sent");
      expect(net.sent(COPY)).toHaveLength(1);
    }),
  );
  it.effect.each<[string, boolean]>([
    ["looks for the column again", true],
    ["does not go on without it", false],
  ])("records which table is new, and %s", ([, once]) =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* Effect.promise(() =>
        rm(join(p.migrations, p.rebuilds), { recursive: true }),
      );
      yield* p.addMigration(
        "first",
        "CREATE TABLE t (id UInt8) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.addMigration("rebuild", rebuildSql());
      // The first statement remembers which columns the journal has.
      const net = yield* faulty(p.url, {
        match: /name IN \('duration_ms','table_ids'\)/,
        fault: { status: 200, body: "" },
        once,
      });
      yield* p.apply(net.url, once ? /statements applied/ : /Unknown outcome/);
      if (!once)
        yield* p.cmd(["migrate", "resolve", net.sent(CREATE)[0]!.queryId!]);
      yield* p.finish();
    }),
  );
  it.effect("does not leave out a column that it cannot see", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, {
        match: /default_kind AS kind/,
        fault: {
          status: 200,
          body: ["id UInt32", "day Date"]
            .map((column) => {
              const [name, type] = column.split(" ");
              return JSON.stringify({ name, type, kind: "", value: "" }) + "\n";
            })
            .join(""),
        },
      });
      yield* p.rebuild("run", paused, /Cannot see column v of events/, net.url);
      expect(net.sent(COPY)).toHaveLength(0);
      yield* p.finish();
    }),
  );
  const EMPTY = /total_rows=0/;
  const DEFINITION = / AS sql, cols AS columns/;
  it.effect.each<[string, string, string, RegExp]>([
    [
      "with rows that gets the name",
      "PARTITION BY day ORDER BY (v, id)",
      "1",
      EMPTY,
    ],
    [
      "with another definition that gets the name",
      "ORDER BY id",
      "0",
      DEFINITION,
    ],
    [
      "that gets the name after its definition was compared",
      "ORDER BY id",
      "0",
      EMPTY,
    ],
  ])("does not record a table %s during apply", ([, keys, rows, at]) =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.command(
        `CREATE TABLE other (id UInt32, day Date, v String) ENGINE=MergeTree ${keys}`,
      );
      yield* p.command(
        `INSERT INTO other SELECT 9, '2026-01-01', 'x' FROM numbers(${rows})`,
      );
      const exchange = p.command("EXCHANGE TABLES events_new AND other");
      const net = yield* before(p.url, [CREATE, Effect.void], [at, exchange]);
      yield* p.apply(net.url, /Unknown outcome/);
      const attempt = net.sent(CREATE)[0]!.queryId!;
      const refused =
        /events_new is not empty|Cannot prove the intended change/;
      yield* p.cmd(["migrate", "resolve", attempt], refused);
      yield* p.rebuild("restart", [], /Unknown outcome/);
      yield* exchange;
      // The same during resolve.
      const again = yield* before(p.url, [at, exchange]);
      yield* p.at(again.url)(["migrate", "resolve", attempt], refused);
      yield* exchange;
      yield* p.cmd(["migrate", "resolve", attempt]);
      yield* p.finish();
      expect(yield* p.count("other")).toBe(Number(rows));
    }),
  );
  it.effect("does not restart if it cannot see all rows that it drops", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const net = yield* faulty(p.url, {
        match: ({ sql, params }) =>
          /FROM system.parts AS p/.test(sql) &&
          [...params.values()].includes("events_new"),
        fault: {
          status: 200,
          body: '{"id":"1","block":"1","rows":"2","bytes":"10"}\n',
        },
      });
      yield* p.rebuild("restart", [], /Cannot read the parts/, net.url);
      yield* p.apply();
      expect(yield* p.count("events")).toBe(4);
    }),
  );
  it.effect.each([
    ["with rows", "PARTITION BY day ORDER BY (v, id)", "1"],
    ["with another definition", "ORDER BY id", "0"],
  ])(
    "does not record a table %s that gets the name during a restart",
    ([, keys, rows]) =>
      Effect.gen(function* () {
        const p = yield* created();
        yield* p.command(
          `CREATE TABLE other (id UInt32, day Date, v String) ENGINE=MergeTree ${keys}`,
        );
        yield* p.command(
          `INSERT INTO other SELECT 9, '2026-01-01', 'x' FROM numbers(${rows})`,
        );
        const exchange = p.command("EXCHANGE TABLES events_new AND other");
        const net = yield* before(
          p.url,
          [CREATE, Effect.void],
          [/FROM clickbox\.j_\w+(?<!_backfills)\b/, exchange],
        );
        const refused = /not empty or not as the migration defines/;
        yield* p.restart(net.url, refused);
        yield* p.rebuild("restart", [], refused);
        yield* exchange;
        // The empty table is there already, so nothing needs approval.
        yield* p.rebuild("restart");
        yield* p.finish();
        expect(yield* p.count("other")).toBe(Number(rows));
      }),
  );
  it.effect("does not record a newer table when apply stalls", () =>
    Effect.gen(function* () {
      const p = yield* project();
      let made = false;
      const slow = yield* hold(p.url, (sql) => {
        made ||= CREATE.test(sql);
        return made && sql.startsWith("SELECT toString(uuid) AS uuid");
      });
      const late = start(p, slow.url, ["migrate", "apply"]);
      yield* slow.waiting;
      const old = yield* p.uuid("events_new");
      yield* p.cmd(["migrate", "resolve", slow.sent(CREATE)[0]!.queryId!]);
      yield* p.restart();
      expect(yield* p.uuid("events_new")).not.toBe(old);
      slow.release();
      expect(yield* Effect.promise(() => late)).toContain(
        "migrate resolve recorded it before this command did",
      );
      yield* p.finish();
    }),
  );
  it.effect("does not record a newer table when two commands resolve", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* Effect.promise(() =>
        rm(join(p.migrations, p.rebuilds), { recursive: true }),
      );
      const create = "CREATE TABLE t (id UInt8) ENGINE=MergeTree ORDER BY id";
      yield* p.addMigration("made", create);
      const net = yield* faulty(p.url, {
        match: /^\s*CREATE TABLE t /,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      const attempt = net.sent(/^\s*CREATE TABLE t /)[0]!.queryId!;
      const slow = yield* hold(p.url, (sql) =>
        sql.startsWith("SELECT toString(uuid) AS uuid"),
      );
      const late = start(p, slow.url, ["migrate", "resolve", attempt]);
      yield* slow.waiting;
      yield* p.cmd(["migrate", "resolve", attempt]);
      yield* p.addMigration("moved", "RENAME TABLE t TO archive;\n" + create);
      yield* p.apply();
      slow.release();
      expect(yield* Effect.promise(() => late)).toContain(
        "Another command ended this attempt first",
      );
      expect(yield* p.cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
      expect(yield* p.cmd(["schema", "diff"])).toMatchObject({ changes: [] });
    }),
  );
  it.effect("does not restart after a swap that may have run", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const net = yield* faulty(p.url, {
        match: /^\s*EXCHANGE/,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      yield* p.rebuild("restart", [], /Unknown outcome/);
      const attempt = net.sent(/^\s*EXCHANGE/)[0]!.queryId!;
      yield* p.cmd(["migrate", "resolve", attempt]);
      yield* p.rebuild(
        "restart",
        [],
        /tables are swapped, but.*Keep writes paused/,
      );
      yield* p.apply();
      expect(yield* p.count("events_old_1")).toBe(4);
      expect(yield* p.count("events")).toBe(4);
    }),
  );
  it.effect("does not drop the table when a swap starts during a restart", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const { confirmation } = yield* p.rebuild("restart");
      const slow = yield* hold(p.url, (sql) => CLOSED.test(sql));
      const restart = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      const net = yield* faulty(p.url, {
        match: /^\s*EXCHANGE/,
        fault: "loseResponse",
      });
      yield* p.apply(net.url, /Unknown outcome/);
      slow.release();
      yield* Effect.promise(() => restart);
      expect(slow.sent(DROP)).toHaveLength(0);
      expect(yield* p.count("events")).toBe(4);
    }),
  );
  it.effect("stops a restart when a swap is recorded but not yet sent", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const { confirmation } = yield* p.rebuild("restart");
      const slow = yield* hold(p.url, (sql) => CLOSED.test(sql));
      const restart = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      // The table still has its old UUID, so only the journal shows this swap.
      const swap = yield* hold(p.url, (sql) => /^\s*EXCHANGE/.test(sql));
      const { confirmation: approval } = yield* p.cmd(["migrate", "plan"]);
      const apply = start(p, swap.url, [
        "migrate",
        "apply",
        "--confirm",
        approval,
      ]);
      yield* swap.waiting;
      slow.release();
      expect(yield* Effect.promise(() => restart)).toContain(
        "Unknown outcome for attempt",
      );
      expect(slow.sent(DROP)).toHaveLength(0);
      swap.release();
      yield* Effect.promise(() => apply);
      expect(yield* p.count("events")).toBe(4);
    }),
  );
  it.effect.each([
    ["", ""],
    [
      " with cached results",
      "use_query_cache = 1, query_cache_system_table_handling = 'save', query_cache_nondeterministic_function_handling = 'save'",
    ],
  ])("does not swap in a table that nobody approved%s", ([, settings]) =>
    Effect.gen(function* () {
      if (settings && !createUsers) return;
      const p = yield* created();
      yield* p.rebuild("run", paused);
      const { confirmation } = yield* p.cmd(["migrate", "plan"]);
      const slow = yield* hold(
        settings ? yield* userWith(p, settings) : p.url,
        (sql) => STARTED.test(sql) && /#00000003"/.test(sql),
      );
      const apply = start(p, slow.url, [
        "migrate",
        "apply",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      yield* p.restart();
      yield* p.rebuild("run", paused);
      slow.release();
      expect(yield* Effect.promise(() => apply)).toMatch(
        /events_new was replaced after approval/,
      );
      expect(slow.sent(/^\s*EXCHANGE/)).toHaveLength(0);
      yield* p.finish();
    }),
  );
  it.effect("does not drop a table that somebody else put there", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.command("DROP TABLE events_new SYNC");
      yield* p.command(
        "CREATE TABLE events_new (id UInt32, day Date, v String) ENGINE=MergeTree PARTITION BY day ORDER BY (v, id)",
      );
      yield* p.rebuild("restart", [], /Something other than Clickbox/);
      expect(yield* p.uuid("events_new")).toBeDefined();
    }),
  );

  it.effect("lets only one restart work at a time", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      const { confirmation } = yield* p.rebuild("restart");
      const restart = [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ];
      const slow = yield* hold(p.url, (sql) => ASIDE.test(sql));
      const first = start(p, slow.url, restart);
      yield* slow.waiting;
      yield* p.rebuild("restart", ["--confirm", confirmation], /still running/);
      slow.release();
      expect(yield* Effect.promise(() => first)).toContain("is empty again");
      yield* p.finish();
    }),
  );
  it.effect("stops one of two restarts that start together", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      const { confirmation } = yield* p.rebuild("restart");
      const slow = yield* hold(p.url, (sql) => CLOSED.test(sql));
      const late = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      const other = yield* hold(p.url, (sql) => ASIDE.test(sql));
      const first = start(p, other.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* other.waiting;
      slow.release();
      expect(yield* Effect.promise(() => late)).toContain("still running");
      expect(slow.sent(ASIDE)).toHaveLength(0);
      other.release();
      expect(yield* Effect.promise(() => first)).toContain("is empty again");
      yield* p.finish();
    }),
  );
  it.effect("does not swap while the end of a restart is unknown", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, {
        match: /\/restart".*"phase":"succeeded"/s,
        fault: "close",
      });
      yield* p.restart(net.url, /./);
      yield* p.rebuild("run", paused, /nobody recorded its end/);
      yield* p.cmd(["migrate", "apply"], /nobody recorded its end/);
      yield* p.settle;
      yield* p.finish();
    }),
  );
  it.effect("continues by itself after ClickHouse refused a statement", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const { confirmation } = yield* p.rebuild("restart");
      const slow = yield* hold(p.url, (sql) => CREATE.test(sql));
      const restart = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      yield* p.command(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      slow.release();
      expect(yield* Effect.promise(() => restart)).toContain(
        "ClickHouse refused to create events_new (TABLE_ALREADY_EXISTS)",
      );
      yield* p.command("DROP TABLE events_new SYNC");
      yield* p.rebuild("restart");
      yield* p.finish();
    }),
  );
  it.effect("does not settle a restart whose statement still runs", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: ASIDE, fault: "close" });
      yield* p.restart(net.url, /still rename events_new/);
      const id = net.requests.find((r) => r.fault)!.queryId!;
      // Any running query with this ID stands in for a slow statement.
      const other = yield* connect(p.url);
      const running = other
        .command({
          query:
            "SELECT sleepEachRow(1) FROM numbers(60) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0",
          query_id: id,
        })
        .catch(() => {});
      yield* p
        .rows(`SELECT 1 FROM system.processes WHERE query_id = '${id}'`)
        .pipe(
          Effect.repeat({
            until: (rows) => rows.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
      yield* p.rebuild("resolve", [], /still running/);
      yield* p.command(`KILL QUERY WHERE query_id = '${id}' SYNC`);
      yield* Effect.promise(() => running);
      yield* p.settle;
      yield* p.restart();
      yield* p.finish();
    }),
  );
  it.effect("does not copy after a restart without an end", () =>
    Effect.gen(function* () {
      const p = yield* created();
      // This run reads the jobs before the restart, and the migrations after it.
      const slow = yield* hold(p.url, (sql) =>
        /^SELECT COLUMNS.*FROM clickbox\.j_\w+(?<!_backfills)\b/.test(sql),
      );
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      const net = yield* faulty(p.url, {
        match: /\/restart".*"phase":"succeeded"/s,
        fault: "close",
      });
      yield* p.restart(net.url, /./);
      slow.release();
      expect(yield* Effect.promise(() => run)).toContain(
        "nobody recorded its end",
      );
      expect(slow.sent(COPY)).toHaveLength(0);
      yield* p.settle;
      yield* p.finish();
    }),
  );
  it.effect("needs a journal that records the new table", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.command(`ALTER TABLE ${p.journal} DROP COLUMN table_ids`);
      yield* p.cmd(["migrate", "apply"], /ADD COLUMN IF NOT EXISTS table_ids/);
      expect(yield* p.uuid("events_new")).toBeUndefined();
      yield* p.command(
        `ALTER TABLE ${p.journal} ADD COLUMN IF NOT EXISTS table_ids String`,
      );
      yield* p.cmd(["migrate", "apply"], waiting);
      yield* p.finish();
    }),
  );
  it.effect("needs a new approval when the table has changed", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const { confirmation } = yield* p.rebuild("restart");
      yield* p.command("INSERT INTO events_new VALUES (9, '2026-01-01', 'x')");
      expect(
        yield* p.rebuild("restart", ["--confirm", confirmation]),
      ).toMatchObject({
        state: "confirm",
        next: expect.stringContaining("which Clickbox did not copy there"),
      });
      expect(yield* p.count("events_new")).toBe(1);
      // Also right before the drop.
      const { confirmation: second } = yield* p.rebuild("restart");
      const slow = yield* hold(p.url, (sql) => CLOSED.test(sql));
      const late = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        second,
      ]);
      yield* slow.waiting;
      yield* p.command("INSERT INTO events_new VALUES (8, '2026-01-01', 'x')");
      slow.release();
      expect(yield* Effect.promise(() => late)).toContain(
        "written to since the approval",
      );
      expect(yield* p.count("events_new")).toBe(2);
      yield* p.restart();
      yield* p.finish();
    }),
  );
  it.effect("does not drop a table that got the name of the copy", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      const { confirmation } = yield* p.rebuild("restart");
      const slow = yield* hold(p.url, (sql) => ASIDE.test(sql));
      const late = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      // The user is wrong about this.
      yield* p.settle;
      yield* p.restart();
      yield* p.finish();
      // The name is free again, and now the table that queries use gets it.
      yield* p.command("RENAME TABLE events TO events_new");
      yield* p.command(
        "INSERT INTO events_new VALUES (9, '2026-01-01', 'live')",
      );
      slow.release();
      const message = yield* Effect.promise(() => late);
      const [, back] =
        /(RENAME TABLE events_new_drop_\w+ TO events_new)/.exec(message) ?? [];
      expect(slow.sent(DROP)).toHaveLength(0);
      yield* p.command(back!);
      expect(yield* p.count("events_new")).toBe(5);
    }),
  );
  it.effect("does not record the table of an older restart", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const { confirmation } = yield* p.rebuild("restart");
      let recreated = false;
      const slow = yield* hold(p.url, (sql) => {
        const hit =
          recreated && /FROM clickbox\.j_\w+(?<!_backfills)\b/.test(sql);
        recreated ||= CREATE.test(sql);
        return hit;
      });
      const late = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      // The user is wrong about this.
      yield* p.settle;
      yield* p.rebuild("restart");
      yield* p.restart();
      slow.release();
      yield* Effect.promise(() => late);
      yield* p.finish();
    }),
  );
  it.effect("does not drop the new table of another restart", () =>
    Effect.gen(function* () {
      const p = yield* created();
      yield* p.rebuild("run", [...paused, "--batches", "1"]);
      const { confirmation } = yield* p.rebuild("restart");
      let closed = false;
      const slow = yield* hold(p.url, (sql) => {
        const hit =
          closed && /_backfills/.test(sql) && sql.startsWith("SELECT");
        closed ||= CLOSED.test(sql);
        return hit;
      });
      const late = start(p, slow.url, [
        "rebuild",
        "restart",
        "events",
        "--confirm",
        confirmation,
      ]);
      yield* slow.waiting;
      // The user is wrong about this.
      yield* p.settle;
      yield* p.restart();
      const fresh = yield* p.uuid("events_new");
      slow.release();
      expect(yield* Effect.promise(() => late)).toContain(
        "Another process replaced this table",
      );
      expect(slow.sent(DROP)).toHaveLength(0);
      expect(yield* p.uuid("events_new")).toBe(fresh);
      yield* p.finish();
    }),
  );
  it.effect(
    "does not drop the table that queries use after a swap by hand",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        yield* p.rebuild("run", paused);
        yield* p.command("EXCHANGE TABLES events AND events_new");
        yield* p.rebuild(
          "restart",
          [],
          /not the table that the migrations recorded/,
        );
        yield* p.command("EXCHANGE TABLES events AND events_new");
        yield* p.apply();
        expect(yield* p.count("events")).toBe(4);
      }),
  );
  it.effect("does not take over a new table that has rows already", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, {
        match: CREATE,
        fault: "loseResponse",
      });
      yield* p.restart(net.url, /Unknown whether ClickHouse will still create/);
      yield* p.settle;
      yield* p.command("INSERT INTO events_new VALUES (9, '2026-01-01', 'x')");
      yield* p.rebuild(
        "restart",
        [],
        /not empty or not as the migration defines it/,
      );
      yield* p.command("TRUNCATE TABLE events_new");
      yield* p.rebuild("restart");
      yield* p.finish();
    }),
  );
  it.effect("notices a write in the middle of a run", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const slow = yield* hold(p.url, (sql) =>
        /FROM events WHERE 1\)/.test(sql),
      );
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      // The rows stay the same, so only the block number shows it.
      yield* p.command("ALTER TABLE events DROP PARTITION '2026-01-01'");
      yield* p.command(
        "INSERT INTO events VALUES (0, '2026-01-01', '0'), (2, '2026-01-01', '2')",
      );
      slow.release();
      expect(yield* Effect.promise(() => run)).toContain(
        "was written to during the copy",
      );
      expect((yield* p.jobs).some((j) => j.path.endsWith("/verified"))).toBe(
        false,
      );
    }),
  );
  it.effect.each<readonly [string, number, RegExp]>([
    ["a batch", 1, /Batch 0 is not the same in both tables/],
    ["the whole table", 3, /The tables do not have the same rows/],
  ])("compares the values of %s, not only the rows", ([, nth, message]) =>
    Effect.gen(function* () {
      const p = yield* created();
      let checks = 0;
      const slow = yield* hold(
        p.url,
        (sql) => /reinterpretAsUInt128/.test(sql) && ++checks === nth,
      );
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      // As many rows as before, with other values.
      yield* p.command(
        "INSERT INTO events_new SELECT id + 100, day, v FROM events_new",
      );
      yield* p.command(
        "ALTER TABLE events_new DELETE WHERE id < 100 SETTINGS mutations_sync = 1",
      );
      slow.release();
      expect(yield* Effect.promise(() => run)).toMatch(message);
      yield* p.apply(p.url, /./);
      yield* p.restart();
      yield* p.finish();
    }),
  );

  it.effect("does not send its first insert after a migration has run", () =>
    Effect.gen(function* () {
      const p = yield* created();
      const slow = yield* hold(
        p.url,
        (sql) => STARTED.test(sql) && /rebuild:/.test(sql),
      );
      const run = start(p, slow.url, ["rebuild", "run", "events", ...paused]);
      yield* slow.waiting;
      yield* p.command("TRUNCATE TABLE events");
      yield* p.apply();
      slow.release();
      expect(yield* Effect.promise(() => run)).toContain(
        "A migration has run or started since this copy began",
      );
      expect(slow.sent(COPY)).toHaveLength(0);
      // What is left of that copy does not stop another swap.
      yield* p.addMigration(
        "again",
        rebuildSql().replace("events_old_1", "events_old_2"),
      );
      yield* p.apply();
      expect(yield* p.cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
    }),
  );
  it.effect.each([
    [
      "too little free space",
      /FROM system.disks/,
      '{"n":"1","free":"10"}\n',
      /The copy can need .* 10 B are free/,
    ],
    [
      "parts that it cannot see",
      /FROM system.parts AS p/,
      "",
      /Cannot read the parts/,
    ],
  ] as const)("refuses %s", ([, match, body, message]) =>
    Effect.gen(function* () {
      const p = yield* project();
      const net = yield* faulty(p.url, { match, fault: { status: 200, body } });
      yield* p.at(net.url)(["migrate", "apply"], message);
      expect(yield* p.uuid("events_new")).toBeUndefined();
    }),
  );
  it.effect.skipIf(!createUsers)(
    "needs the grants of the swap before the copy",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const user = yield* role(p.url, [
          `SELECT, INSERT, CREATE TABLE, SHOW ROW POLICIES ON ${p.database}.*`,
          "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
          "SELECT ON system.*",
        ]);
        yield* p.rebuild(
          "run",
          paused,
          /Grant SELECT, INSERT, CREATE TABLE, DROP TABLE on events/,
          user.url,
        );
      }),
  );
});
