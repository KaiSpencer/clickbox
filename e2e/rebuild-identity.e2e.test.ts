import { expect } from "@effect/vitest";
import { Effect, Schedule } from "effect";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { STARTED, hold, start } from "./hold.ts";
import {
  ASIDE,
  CLOSED,
  COPY,
  CREATE,
  DROP,
  before,
  created,
  faulty,
  paused,
  project,
  rebuildSql,
  userWith,
  waiting,
} from "./rebuild-project.ts";
import { connect, createUsers, role, serverTests } from "./server.ts";

const LOOK = /apply_deleted_mask = 0/;
const JOURNAL_LOOK = /_backfills\) AS visible/;

serverTests("Rebuild", (it) => {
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
        fault: { status: 200, body: '{"filter":"","names":[]}\n' },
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
        /AS events FROM clickbox\.j_\w+(?<!_backfills)\b/.test(sql),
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
