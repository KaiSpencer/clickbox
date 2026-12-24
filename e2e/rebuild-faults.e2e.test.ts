import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { clickbox } from "./fixtures.ts";
import { STARTED, hold, start } from "./hold.ts";
import { proxy, type Rule } from "./proxy.ts";
import {
  ASIDE,
  CLOSED,
  COPY,
  CREATE,
  DROP,
  OLD_COPY,
  asOldVersion,
  before,
  created,
  faulty,
  hidesOld,
  paused,
  project,
  rebuildSql,
  userWith,
  waiting,
} from "./rebuild-project.ts";
import {
  connect,
  createUsers,
  missingInsert,
  role,
  serverTests,
} from "./server.ts";

const IDENTITY = /"phase":"identity"/;
const keep =
  "Keep writes to events paused until clickbox migrate apply has swapped the tables.";

serverTests("Rebuild", (it) => {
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

  // An insert of version 0.9.0 or older could write to the next table.
  const copied = (phase: string) =>
    new RegExp(
      `FORMAT JSONEachRow[^]*"path":"rebuild:[^"]*/insert/0"[^]*"phase":"${phase}"`,
    );
  // The whole error of a run.
  const message = (p: { cwd: string; migrations: string }, url: string) =>
    Effect.map(
      clickbox(
        ["rebuild", "run", "events", ...paused, p.migrations, "--json"],
        url,
        p.cwd,
      ),
      ({ stdout }) => JSON.parse(stdout).error as string,
    );
  const copyInserts = (p: Effect.Success<ReturnType<typeof project>>) =>
    Effect.map(p.jobs, (jobs) =>
      jobs.filter((j) => j.path.endsWith("/insert/0")).map((j) => j.phase),
    );
  it.effect.each<readonly [string, Rule["fault"]]>([
    ["is not written", { status: 503 }],
    ["is written without an answer", "loseResponse"],
  ])("does not copy a batch again whose record %s", ([, fault]) =>
    Effect.gen(function* () {
      const p = yield* created();
      const net = yield* faulty(p.url, { match: copied("succeeded"), fault });
      expect(yield* message(p, net.url)).toBe(
        `events: Unknown outcome for batch 0 (${net.sent(COPY)[0]!.queryId}). It is not sent again. When the insert has ended, run clickbox rebuild resolve events. ${keep}`,
      );
      expect(net.sent(COPY)).toHaveLength(1);
      if (fault === "loseResponse")
        expect(yield* copyInserts(p)).toEqual(["started", "succeeded"]);
      else {
        expect(yield* copyInserts(p)).toEqual(["started"]);
        yield* p.rebuild("run", paused, /rebuild resolve events/);
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        yield* p.rebuild("resolve");
      }
      yield* p.finish();
    }),
  );

  // The checks before the copy find a missing grant, so this one goes later.
  it.effect.skipIf(!createUsers)(
    "sends a refused batch again, unless the refusal is not recorded",
    () =>
      Effect.gen(function* () {
        const p = yield* created();
        const user = yield* role(p.url, [
          `ALL ON ${p.database}.*`,
          "SELECT, INSERT, CREATE TABLE, CREATE DATABASE ON clickbox.*",
          "SELECT ON system.*",
        ]);
        const admin = yield* connect(p.url);
        const table = p.database + ".events_new";
        const revoked: Rule = {
          match: COPY,
          fault: {
            holdRequest: () =>
              admin.command({
                query: `REVOKE INSERT ON ${table} FROM ${user.name}`,
              }),
          },
        };
        const first = yield* faulty(user.url, revoked);
        expect(yield* message(p, first.url)).toBe(
          `events: ClickHouse rejected batch 0. Grant ${yield* missingInsert(p.rows, "id, day, v", table)}, then run the copy again. ${keep}`,
        );
        expect(yield* copyInserts(p)).toEqual(["failed", "started"]);

        yield* Effect.promise(() =>
          admin.command({ query: `GRANT INSERT ON ${table} TO ${user.name}` }),
        );
        const second = yield* faulty(user.url, revoked, {
          match: copied("failed"),
          fault: { status: 503 },
        });
        expect(yield* message(p, second.url)).toMatch(
          /^events: Unknown outcome for batch 0 /,
        );
        expect(second.sent(COPY)).toHaveLength(1);
        expect(yield* copyInserts(p)).toEqual(["failed", "started", "started"]);
        // Not even with every grant.
        yield* p.rebuild("run", paused, /rebuild resolve events/);
        expect(yield* p.count("events_new")).toBe(0);
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        yield* p.rebuild("resolve", [], /ended with an error/);
        yield* p.restart();
        yield* p.finish();
      }),
  );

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
        older.command({
          query: OLD_COPY,
          query_id: attempt,
          // As 0.9.0 did. Otherwise ClickHouse 26.10 and later queue the insert.
          clickhouse_settings: { async_insert: 0, wait_end_of_query: 1 },
        }),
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
          sql.includes("AS events FROM") &&
          !sql.includes("_backfills") &&
          ++reads > 1,
        fault: { status: 200, body: '{"filter":"","n":"0","events":[]}\n' },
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
        (sql) => sql.includes("AS events FROM") && ++reads === 2,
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
          sql.startsWith("SELECT name FROM system.columns") &&
          [...params.values()].includes(p.journal.split(".").at(-1)!),
        fault: { status: 200, body: "" },
      });
      yield* p.apply(net.url, /needs the UUID of the new table/);
      expect(yield* p.uuid("events_new")).toBeUndefined();
    }),
  );
});
