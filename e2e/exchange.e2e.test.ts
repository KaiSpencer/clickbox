import { spawn } from "node:child_process";
import { join } from "node:path";
import { Effect, Fiber, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { cli, clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import {
  connect,
  createUsers,
  emptyProject,
  fixture,
  role,
  serverTests,
} from "./server.ts";

// EXCHANGE TABLES swaps back if it runs twice, so every case checks which table
// has which name, and how often the statement reached the server.
const EXCHANGE = /EXCHANGE TABLES/;
const RENAME = /RENAME TABLE/;
const swap = "EXCHANGE TABLES events AND events_new";
const rename = "RENAME TABLE events_new TO events_old";
const memory = {
  status: 500,
  body: "Code: 241. DB::Exception: Memory limit (total) exceeded. (MEMORY_LIMIT_EXCEEDED)",
};

// events holds row 1 and events_new holds row 2.
const project = Effect.fn("Exchange.project")(function* (
  definition = "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY (id, id + 1) PRIMARY KEY id",
) {
  const p = yield* fixture;
  yield* p.addMigration("copy", definition);
  yield* p.exec(["migrate", "apply"]);
  yield* p.command("INSERT INTO events VALUES (1)");
  yield* p.command("INSERT INTO events_new (id) VALUES (2)");
  const at =
    (url: string) =>
    (args: string[], failure?: RegExp): Effect.Effect<any> =>
      clickboxJson([...args, p.migrations], url, failure, p.cwd) as any;
  const ids = (table: string) =>
    Effect.map(p.rows(`SELECT id FROM ${table} ORDER BY id`), (rows) =>
      (rows as { id: number }[]).map((r) => r.id),
    );
  return {
    ...p,
    at,
    ids,
    apply: (url: string, failure?: RegExp) =>
      Effect.gen(function* () {
        const { confirmation } = yield* at(p.url)(["migrate", "plan"]);
        return yield* at(url)(
          [
            "migrate",
            "apply",
            ...(confirmation ? ["--confirm", confirmation] : []),
          ],
          failure,
        );
      }),
    phases: (path: string) =>
      Effect.map(
        p.rows(
          `SELECT phase FROM ${p.journal} WHERE database_name = currentDatabase() AND path = '${path}' ORDER BY phase`,
        ),
        (rows) => (rows as { phase: string }[]).map((r) => r.phase),
      ),
    clean: Effect.gen(function* () {
      expect(yield* at(p.url)(["migrate", "status"])).toMatchObject({
        pending: 0,
      });
      expect(yield* at(p.url)(["schema", "diff"])).toMatchObject({
        changes: [],
      });
    }),
  };
});

// The CLI in a process of its own. Commands in this one never overlap.
const start = (
  p: { cwd: string; migrations: string },
  url: string,
  args: readonly string[],
) => {
  const child = spawn(process.execPath, [cli, ...args, p.migrations], {
    cwd: p.cwd,
    env: { ...process.env, CLICKBOX_URL: url },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (output += chunk));
  return new Promise<string>((done) => child.on("close", () => done(output)));
};
// A job that copies events into events_new.
const backfill = (p: Effect.Success<ReturnType<typeof project>>) =>
  Effect.gen(function* () {
    yield* p.fs.makeDirectory(join(p.dir, "backfills", "copy"), {
      recursive: true,
    });
    yield* p.file(
      "backfills/copy/backfill.json",
      JSON.stringify({
        source: "events",
        destination: "events_new",
        from: 1,
        to: 4,
        batchSize: 2,
      }),
    );
    yield* p.file(
      "backfills/copy/backfill.sql",
      "INSERT INTO events_new SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
    );
    yield* p.file(
      "backfills/copy/verify.sql",
      "SELECT (SELECT count() FROM events_new WHERE id >= {from:UInt64} AND id < {to:UInt64}) = (SELECT count() FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}) AS ok",
    );
  });

type At = (sql: string, started: boolean) => boolean;
// Holds the requests that match, for each matcher until that one is released.
// A matcher knows whether a start came through before.
const holdAt = Effect.fn("Exchange.holdAt")(function* (
  url: string,
  matchers: readonly At[],
) {
  const points = matchers.map(() => {
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    return { gate, arrived };
  });
  let started = false;
  const slow = yield* proxy(url, {
    rules: matchers.map((match, i) => ({
      match: ({ sql }) => {
        const hit = match(sql, started);
        // The rules of one request run in order, and the last one ends it.
        if (hit || i === matchers.length - 1) started ||= STARTED.test(sql);
        return hit;
      },
      fault: {
        holdRequest: () => {
          points[i]!.arrived.resolve();
          return points[i]!.gate.promise;
        },
      },
    })),
  });
  return {
    ...slow,
    points: points.map(({ gate, arrived }) => ({
      release: () => gate.resolve(),
      waiting: Effect.promise(() => arrived.promise),
    })),
  };
});
const hold = (url: string, match: At) =>
  Effect.map(holdAt(url, [match]), ({ points, ...slow }) => ({
    ...slow,
    ...points[0]!,
  }));
const STARTED = /"phase":"started"/;
const run = "backfill run copy --ingestion-paused".split(" ");
const resume = "backfill resume copy --ingestion-paused".split(" ");

serverTests("EXCHANGE TABLES", (it) => {
  it.effect("swaps a rebuilt table under its views", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.addMigration(
        "view",
        "CREATE TABLE totals (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW mv TO totals AS SELECT id FROM events",
      );
      yield* p.exec(["migrate", "apply"]);
      const dir = yield* p.addMigration("swap", swap + ";\n" + rename);
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(plan.confirmation).toBeTruthy();
      expect(
        plan.statements.find((s: any) => EXCHANGE.test(s.sql)).warning,
      ).toContain("Pause writes to both tables");
      yield* p.exec(["migrate", "apply"], /current approval/);
      expect((yield* p.apply(p.url)).applied).toEqual([
        dir + "/migration.sql#00000001",
        dir + "/migration.sql#00000002",
      ]);
      expect(yield* p.ids("events")).toEqual([2]);
      expect(yield* p.ids("events_old")).toEqual([1]);
      yield* p.command("INSERT INTO events VALUES (3)");
      expect(yield* p.ids("totals")).toEqual([3]);
      yield* p.clean;
      const uuids = (table: string) =>
        p.rows(
          `SELECT toString(uuid) AS uuid FROM system.tables WHERE database = currentDatabase() AND name = '${table}'`,
        ) as Effect.Effect<{ uuid: string }[], any, any>;
      const [recorded] = (yield* p.rows(
        `SELECT table_ids FROM ${p.journal} WHERE database_name = currentDatabase() AND path = '${dir}/migration.sql#00000001' AND phase = 'succeeded'`,
      )) as { table_ids: string }[];
      for (const table of ["events", "events_old"])
        expect(recorded!.table_ids).toContain((yield* uuids(table))[0]!.uuid);
      // Both UUIDs are recorded, so a later swap by hand is drift.
      yield* p.addMigration(
        "again",
        "CREATE TABLE spare (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.exec(["migrate", "apply"]);
      yield* p.command("EXCHANGE TABLES events_old AND spare");
      yield* p.exec(
        ["schema", "diff"],
        /"name":"events_old","change":"replaced".*"name":"spare","change":"replaced"/s,
      );
    }),
  );

  // Identical definitions leave only the UUIDs to prove the swap.
  it.effect.each([
    ["another sorting key", undefined],
    [
      "the same definition",
      "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id",
    ],
  ] as const)("resolves a lost answer with %s", ([, definition]) =>
    Effect.gen(function* () {
      const p = yield* project(definition);
      const dir = yield* p.addMigration("swap", swap + ";\n" + rename);
      const path = dir + "/migration.sql#00000001";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: "loseResponse", once: true }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      expect(yield* p.phases(path)).toEqual(["started", "unknown"]);
      const cmd = p.at(faulty.url);
      yield* cmd(["migrate", "apply"], /Unknown outcome/);
      expect(faulty.sent(EXCHANGE)).toHaveLength(1);
      const attempt = faulty.sent(EXCHANGE)[0]!.queryId!;
      expect(yield* cmd(["migrate", "resolve", attempt])).toMatchObject({
        path,
      });
      expect(yield* p.phases(path)).toEqual(["started", "unknown", "verified"]);
      yield* p.apply(faulty.url);
      expect(faulty.sent(EXCHANGE)).toHaveLength(1);
      expect(yield* p.ids("events")).toEqual([2]);
      expect(yield* p.ids("events_old")).toEqual([1]);
      yield* p.clean;
    }),
  );

  it.effect("runs once when two processes apply the same swap", () =>
    Effect.gen(function* () {
      const p = yield* project();
      let expected = [2];
      for (let round = 0; round < 12; round++) {
        const path = (yield* p.addMigration("swap", swap)) + "/migration.sql";
        const { confirmation } = yield* p.exec(["migrate", "plan"]);
        const seen = yield* proxy(p.url);
        const apply = ["migrate", "apply", "--confirm", confirmation];
        yield* Effect.promise(() =>
          Promise.all([start(p, seen.url, apply), start(p, seen.url, apply)]),
        );
        expect(seen.sent(EXCHANGE).length).toBeLessThanOrEqual(1);
        // Both can stop. The next apply then continues.
        if (!seen.sent(EXCHANGE).length) yield* p.apply(seen.url);
        expect(seen.sent(EXCHANGE)).toHaveLength(1);
        expect(yield* p.ids("events")).toEqual(expected);
        const phases = yield* p.phases(path);
        expect(phases.filter((phase) => phase === "succeeded")).toHaveLength(1);
        expect(phases.filter((phase) => phase === "started")).toHaveLength(
          1 + phases.filter((phase) => phase === "failed").length,
        );
        yield* p.clean;
        expected = expected[0] === 2 ? [1] : [2];
      }
    }),
  );

  // Hold one process at a point while another one runs from start to end.
  it.effect.each<
    readonly [
      string,
      (sql: string, started: boolean) => boolean,
      boolean,
      boolean?,
    ]
  >([
    [
      "before it records its start",
      (sql: string) => /"phase":"started"/.test(sql),
      false,
    ],
    [
      "between its start and its look at the journal",
      (sql: string, started: boolean) => started && sql.startsWith("EXISTS"),
      true,
    ],
    [
      "before it records its start, with another name for the migration",
      (sql: string) => /"phase":"started"/.test(sql),
      false,
      true,
    ],
  ])("does not swap twice if one stops %s", ([, at, continues, renamed]) =>
    Effect.gen(function* () {
      const p = yield* project();
      const path = (yield* p.addMigration("swap", swap)) + "/migration.sql";
      let release = () => {};
      const gate = new Promise<void>((done) => (release = done));
      let arrived = () => {};
      const waiting = new Promise<void>((done) => (arrived = done));
      let started = false;
      const slow = yield* proxy(p.url, {
        rules: [
          {
            match: ({ sql }) => {
              const hit = at(sql, started);
              started ||= /"phase":"started"/.test(sql);
              return hit;
            },
            fault: {
              holdRequest: () => {
                arrived();
                return gate;
              },
            },
            once: true,
          },
        ],
      });
      const { confirmation } = yield* p.exec(["migrate", "plan"]);
      const apply = ["migrate", "apply", "--confirm", confirmation];
      let first = { ...p, apply };
      if (renamed) {
        const migrations = p.migrations + "_renamed";
        const name = path.split("/")[0]!;
        yield* p.fs.copy(p.migrations, migrations);
        yield* p.fs.rename(
          join(migrations, name),
          join(migrations, name + "2"),
        );
        const plan = yield* clickboxJson(
          ["migrate", "plan", migrations],
          p.url,
          undefined,
          p.cwd,
        );
        const token = (plan as { confirmation: string }).confirmation;
        first = {
          ...p,
          migrations,
          apply: ["migrate", "apply", "--confirm", token],
        };
      }
      const run = start(first, slow.url, first.apply);
      yield* Effect.promise(() => waiting);
      // The second process sees the first one only if that has started.
      const fast = yield* proxy(p.url);
      yield* p.at(fast.url)(apply, continues ? /./ : undefined);
      release();
      const output = yield* Effect.promise(() => run);
      if (!continues)
        expect(output).toContain("Another migrate apply has run statements");
      expect([...slow.sent(EXCHANGE), ...fast.sent(EXCHANGE)]).toHaveLength(1);
      expect(yield* p.ids("events")).toEqual([2]);
      expect([...(yield* p.phases(path))].sort()).toEqual(
        continues || renamed
          ? ["started", "succeeded"]
          : ["failed", "started", "started", "succeeded"],
      );
      yield* p.clean;
    }),
  );

  it.effect("does not swap after an old answer from the journal", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const path = (yield* p.addMigration("swap", swap)) + "/migration.sql";
      let started = false;
      const stale = yield* proxy(p.url, {
        rules: [
          {
            match: ({ sql }) => {
              started ||= /"phase":"started"/.test(sql);
              return started && sql.startsWith("SELECT COLUMNS(");
            },
            // No rows.
            fault: { status: 200, body: "" },
            once: true,
          },
        ],
      });
      yield* p.apply(stale.url, /Cannot read the journal to check for another/);
      expect(stale.requests.filter((r) => r.fault)).toHaveLength(1);
      expect(stale.sent(EXCHANGE)).toEqual([]);
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
      yield* p.apply(p.url);
      yield* p.clean;
    }),
  );

  it.effect("does not resolve one of two unknown attempts", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.addMigration("swap", swap);
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: "loseResponse", once: true }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      yield* p.command(
        `INSERT INTO ${p.journal} (project, database_name, path, digest, attempt, phase) SELECT project, database_name, path, digest, 'x' || attempt, 'started' FROM ${p.journal} WHERE phase = 'unknown' AND database_name = currentDatabase()`,
      );
      const { attempt } = yield* p.exec(["migrate", "status"]);
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /more than one attempt that Clickbox cannot rule out: .* and x?/,
      );
    }),
  );

  it.effect("resolves after the CLI is killed", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const dir = yield* p.addMigration("swap", swap);
      const path = dir + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: "holdResponse", once: true }],
      });
      const { confirmation } = yield* p.exec(["migrate", "plan"]);
      const child = spawn(
        process.execPath,
        [cli, "migrate", "apply", "--confirm", confirmation, p.migrations],
        {
          cwd: p.cwd,
          env: { ...process.env, CLICKBOX_URL: faulty.url },
          stdio: "ignore",
        },
      );
      const closed = new Promise((done) => child.on("close", done));
      const sent = yield* faulty.held(EXCHANGE);
      child.kill("SIGKILL");
      yield* Effect.promise(() => closed);
      expect(yield* p.phases(path)).toEqual(["started"]);
      yield* p.exec(["migrate", "apply"], /Unknown outcome/);
      yield* p.exec(["migrate", "resolve", sent.queryId!]);
      expect((yield* p.exec(["migrate", "apply"])).applied).toEqual([]);
      expect(yield* p.ids("events")).toEqual([2]);
      yield* p.clean;
    }),
  );

  it.effect("keeps a request that never arrived blocked", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const dir = yield* p.addMigration("swap", swap);
      const path = dir + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: "close", once: true }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      const attempt = faulty.requests.find((r) => r.fault)!.queryId!;
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /The tables are not swapped.*may still arrive.*events had UUID [-0-9a-f]{36} and events_new had [-0-9a-f]{36}/s,
      );
      expect(yield* p.phases(path)).toEqual(["started", "unknown"]);
      // The way out that the recovery guide describes. The proxy dropped the request.
      yield* p.command(swap);
      yield* p.exec(["migrate", "resolve", attempt]);
      expect(yield* p.ids("events")).toEqual([2]);
      yield* p.clean;
    }),
  );

  it.effect("waits for a job, then swaps and creates the view again", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE totals (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id",
      );
      const view =
        "CREATE MATERIALIZED VIEW mv TO totals AS SELECT id, count() AS n FROM events GROUP BY id";
      yield* p.addMigration("view", view);
      yield* p.exec(["migrate", "apply"]);
      yield* p.command("TRUNCATE TABLE events_new");
      yield* backfill(p);
      const dir = yield* p.addMigration(
        "swap",
        ["DROP VIEW mv", swap, rename, view].join(";\n"),
      );
      yield* p.file(
        join("migrations", dir, "requires.json"),
        '{"backfill":"copy"}',
      );
      const run = yield* p.exec([
        "backfill",
        "run",
        "copy",
        "--ingestion-paused",
      ]);
      expect(run.state).toBe("verified");
      yield* p.apply(p.url);
      expect(yield* p.ids("events")).toEqual([1]);
      expect(yield* p.ids("events_old")).toEqual([1]);
      yield* p.clean;
    }),
  );

  it.effect("creates a backfill that runs after a swap of its source", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE totals (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW mv TO totals AS SELECT id, count() AS n FROM events GROUP BY id",
      );
      const dir = yield* p.addMigration(
        "swap",
        "EXCHANGE TABLES events_new AND events",
      );
      const made = yield* p.exec(
        "backfill create fill --view mv --from 0 --to 10 --batch-size 5".split(
          " ",
        ),
      );
      expect(made.spec.requires).toBe(dir);
    }),
  );

  it.effect("stops a backfill created before a swap of its source", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.addMigration(
        "view",
        "CREATE TABLE totals (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW mv TO totals AS SELECT id, count() AS n FROM events GROUP BY id",
      );
      yield* p.exec(["migrate", "apply"]);
      yield* p.exec(
        "backfill create fill --view mv --from 0 --to 10 --batch-size 5".split(
          " ",
        ),
      );
      const dir = yield* p.addMigration("swap", swap);
      yield* p.apply(p.url);
      yield* p.exec(
        ["backfill", "run", "fill", "--ingestion-paused"],
        new RegExp(
          `events changed after this job was created, in ${dir}\\. .*create the job again`,
        ),
      );
      expect(yield* p.ids("totals")).toEqual([]);
    }),
  );

  it.effect("does not call a swap absent while its query runs", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.addMigration("swap", swap);
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: "close", once: true }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      const attempt = faulty.requests.find((r) => r.fault)!.queryId!;
      // Any running query with this ID stands in for a slow swap.
      const other = yield* connect(p.url);
      const running = other
        .command({
          query:
            "SELECT sleepEachRow(1) FROM numbers(60) SETTINGS max_block_size = 1, function_sleep_max_microseconds_per_block = 0",
          query_id: attempt,
        })
        .catch(() => {});
      yield* p
        .rows(`SELECT 1 FROM system.processes WHERE query_id = '${attempt}'`)
        .pipe(
          Effect.repeat({
            until: (rows) => rows.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
          Effect.timeout("10 seconds"),
        );
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /EXCHANGE TABLES is still running/,
      );
      // Without that table, nothing tells whether it still runs.
      const blind = yield* proxy(p.url, {
        rules: [{ match: /FROM system\.processes/, fault: memory }],
      });
      yield* p.at(blind.url)(
        ["migrate", "resolve", attempt],
        /Cannot check whether EXCHANGE TABLES is still running/,
      );
      // Another account sees it too.
      if (createUsers) {
        const user = yield* role(p.url, [
          `SELECT, SHOW ON ${p.database}.*`,
          "SELECT ON system.*",
          "SELECT, SHOW ON clickbox.*",
        ]);
        yield* p.at(user.url)(
          ["migrate", "resolve", attempt],
          /EXCHANGE TABLES is still running/,
        );
      }
      yield* p.command(`KILL QUERY WHERE query_id = '${attempt}' SYNC`);
      yield* Effect.promise(() => running);
      yield* p.exec(
        ["migrate", "resolve", attempt],
        /The tables are not swapped/,
      );
    }),
  );

  it.effect("does not resolve a swap with a third table", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.addMigration("swap", swap);
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: "loseResponse", once: true }],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      yield* p.command(
        "CREATE TABLE other (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("EXCHANGE TABLES events_new AND other");
      yield* p.exec(
        ["migrate", "resolve", faulty.sent(EXCHANGE)[0]!.queryId!],
        /events or events_new is now another table/,
      );
    }),
  );

  it.effect("a server error that changed nothing can be retried", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const path = (yield* p.addMigration("swap", swap)) + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [{ match: EXCHANGE, fault: memory, once: true }],
      });
      yield* p.apply(
        faulty.url,
        /rejected this statement \(MEMORY_LIMIT_EXCEEDED\) and changed nothing/,
      );
      expect(yield* p.phases(path)).toEqual(["failed", "started"]);
      yield* p.apply(faulty.url);
      expect(yield* p.ids("events")).toEqual([2]);
      yield* p.clean;
    }),
  );

  it.effect("does not trust a success answer when nothing was swapped", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const path = (yield* p.addMigration("swap", swap)) + "/migration.sql";
      const faulty = yield* proxy(p.url, {
        rules: [
          { match: EXCHANGE, fault: { status: 200, body: "" }, once: true },
        ],
      });
      yield* p.apply(faulty.url, /Unknown outcome/);
      expect(yield* p.phases(path)).not.toContain("succeeded");
      yield* p.exec(["migrate", "apply"], /Unknown outcome/);
      expect(yield* p.ids("events")).toEqual([1]);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "a missing grant is a rejection, also when its answer is lost",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        const path = (yield* p.addMigration("swap", swap)) + "/migration.sql";
        const user = yield* role(p.url, [
          `SELECT, INSERT, SHOW, CREATE TABLE ON ${p.database}.*`,
          `DROP TABLE ON ${p.database}.events`,
          "SELECT ON system.*",
          "SELECT, INSERT, CREATE TABLE, ALTER, SHOW ON clickbox.*",
          "CREATE DATABASE ON clickbox.*",
        ]);
        yield* p.apply(
          user.url,
          /ACCESS_DENIED.*Missing grant .*DROP TABLE ON \w+\.events_new/s,
        );
        expect(yield* p.phases(path)).toEqual(["failed", "started"]);

        const faulty = yield* proxy(p.url, {
          rules: [{ match: EXCHANGE, fault: "close", once: true }],
        });
        yield* p.apply(faulty.url, /Unknown outcome/);
        const sent = faulty.requests.find((r) => r.fault)!;
        // The same request, refused by the server without an answer to the CLI.
        const denied = yield* connect(user.url);
        yield* Effect.flip(
          Effect.tryPromise(() =>
            denied.command({ query: sent.sql, query_id: sent.queryId! }),
          ),
        );
        yield* p.command("SYSTEM FLUSH LOGS");
        const output = yield* Effect.promise(() =>
          start(p, p.url, ["migrate", "resolve", sent.queryId!]),
        );
        expect(output).toContain("rejected " + path + " and changed nothing.");
        yield* p.apply(p.url);
        expect(yield* p.ids("events")).toEqual([2]);
        yield* p.clean;
      }),
  );

  it.effect.each([
    ["before RENAME is sent", /#00000002"[^]*"phase":"started"/, memory],
    ["when RENAME is refused", RENAME, memory],
  ] as const)(
    "continues with RENAME alone after a stop %s",
    ([, match, fault]) =>
      Effect.gen(function* () {
        const p = yield* project();
        const dir = yield* p.addMigration("swap", swap + ";\n" + rename);
        const path = dir + "/migration.sql#0000000";
        const faulty = yield* proxy(p.url, {
          rules: [{ match, fault, once: true }],
        });
        yield* p.apply(faulty.url, /./);
        expect(yield* p.phases(path + "1")).toEqual(["started", "succeeded"]);
        // The old rows wait under the temporary name.
        expect(yield* p.ids("events")).toEqual([2]);
        expect(yield* p.ids("events_new")).toEqual([1]);
        const status = yield* p.exec(["migrate", "status"]);
        if (status.blocked) {
          // RENAME can have run, so the user runs it and resolves.
          yield* p.exec(
            ["migrate", "resolve", status.attempt],
            /events_old|rename/i,
          );
          yield* p.command(rename);
          yield* p.exec(["migrate", "resolve", status.attempt]);
        } else {
          const plan = yield* p.exec(["migrate", "plan"]);
          expect(plan.pending).toBe(1);
          yield* p.apply(faulty.url);
        }
        expect(faulty.sent(EXCHANGE)).toHaveLength(1);
        expect(yield* p.ids("events")).toEqual([2]);
        expect(yield* p.ids("events_old")).toEqual([1]);
        yield* p.clean;
      }),
  );

  it.effect.each([
    ["events", true],
    ["events_new", true],
    ["events", false],
    ["events_new", false],
  ] as const)(
    "a plan does not approve a later %s, UUIDs in the journal %s",
    ([name, recorded]) =>
      Effect.gen(function* () {
        const p = yield* project();
        // Without them, as in an older journal, only the token can tell.
        if (!recorded)
          yield* p.command(
            `ALTER TABLE ${p.journal} UPDATE table_ids = '' WHERE 1 SETTINGS mutations_sync = 1`,
          );
        yield* p.addMigration("swap", swap);
        const { confirmation, token } = yield* p.exec(["migrate", "plan"]);
        expect(token).toBe(confirmation);
        yield* p.command(`CREATE TABLE other AS ${name}`);
        yield* p.command(`EXCHANGE TABLES ${name} AND other`);
        const seen = yield* proxy(p.url);
        yield* p.at(seen.url)(
          ["migrate", "apply", "--confirm", confirmation],
          recorded
            ? new RegExp(name + ": Managed schema drift")
            : /require current approval/,
        );
        expect(seen.sent(EXCHANGE)).toEqual([]);
      }),
  );

  // With a number, the replacement waits for that read of its UUID.
  it.effect.each<readonly [string, string, string, number?]>([
    ["approval", "events_new", ""],
    ["the approval check", "events_new", "", 2],
    [
      "an earlier statement created it",
      "fresh",
      "CREATE TABLE fresh (id UInt32) ENGINE=MergeTree ORDER BY id;\n",
    ],
  ])("refuses a table replaced after %s", ([, name, create, read]) =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.addMigration(
        "swap",
        `${create}ALTER TABLE events ADD COLUMN x UInt8;\nEXCHANGE TABLES events AND ${name}`,
      );
      let release = () => {};
      const gate = new Promise<void>((done) => (release = done));
      let arrived = () => {};
      const waiting = new Promise<void>((done) => (arrived = done));
      let altered = false;
      let reads = 0;
      const faulty = yield* proxy(p.url, {
        rules: [
          {
            match: (request) => {
              altered ||= /ALTER TABLE events ADD/.test(request.sql);
              if (!read) return altered;
              return (
                altered &&
                /toString\(uuid\)/.test(request.sql) &&
                request.params.get("param_name") === name &&
                ++reads === read
              );
            },
            fault: {
              holdRequest: () => {
                arrived();
                return gate;
              },
            },
            once: true,
          },
        ],
      });
      const run = yield* Effect.forkChild(
        p.apply(faulty.url, new RegExp(name + " was replaced after approval")),
      );
      yield* Effect.promise(() => waiting);
      yield* p.command(`CREATE TABLE other AS ${name}`);
      yield* p.command(`EXCHANGE TABLES ${name} AND other`);
      release();
      yield* Fiber.join(run);
      expect(faulty.sent(EXCHANGE)).toEqual([]);
    }),
  );

  it.effect("stops for every unmanaged object that uses either table", () =>
    Effect.gen(function* () {
      const p = yield* project();
      const db = p.database;
      yield* p.command(
        "CREATE TABLE source (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.addMigration("swap", swap);
      // With currentDatabase(), computed names would also stop parallel tests.
      const uses = /\.x uses events/;
      const listed = /\.x uses events\. Clickbox/;
      const unclear = /Cannot tell whether .*\.x \(\w+\) uses events/;
      const source = (options: string) =>
        `DICTIONARY x (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(${options})) LAYOUT(FLAT()) LIFETIME(0)`;
      const refused: [sql: string, reason: RegExp][] = [
        ["VIEW x AS SELECT id FROM events", uses],
        ["VIEW x AS SELECT id FROM events_new", /\.x uses events_new/],
        ["MATERIALIZED VIEW x TO events AS SELECT id FROM source", uses],
        [
          "MATERIALIZED VIEW x TO source AS SELECT id FROM events",
          /uses events.* or adopt it/,
        ],
        [
          `VIEW x AS SELECT id FROM mergeTreeIndex('${db}', concat('ev', 'ents'))`,
          unclear,
        ],
        [
          `VIEW x AS WITH 'events' AS t SELECT id FROM mergeTreeIndex('${db}', t)`,
          unclear,
        ],
        [
          `VIEW x AS SELECT 1 AS id WHERE hasColumnInTable('${db}', 'events', 'n')`,
          uses,
        ],
        // The server lists these itself.
        [
          `TABLE x (id UInt32, CONSTRAINT k CHECK id IN ${db}.events) ENGINE=MergeTree ORDER BY id`,
          listed,
        ],
        [
          `TABLE x (id UInt32, d Date) ENGINE=MergeTree ORDER BY id TTL d + INTERVAL 1 DAY DELETE WHERE id NOT IN (SELECT id FROM ${db}.events)`,
          listed,
        ],
        // Only their definition tells.
        [
          `TABLE x (id UInt32, CONSTRAINT k CHECK id IN (SELECT id FROM ${db}.events)) ENGINE=MergeTree ORDER BY id`,
          uses,
        ],
        [
          `TABLE x (id UInt32, CONSTRAINT k CHECK id IN (SELECT id FROM ${db}.events)) ENGINE=Memory`,
          uses,
        ],
        [
          `TABLE x (id UInt32, PROJECTION p (SELECT id WHERE id IN (SELECT id FROM ${db}.events) ORDER BY id)) ENGINE=MergeTree ORDER BY id`,
          uses,
        ],
        [
          `TABLE x (id UInt32, y UInt8 DEFAULT id IN ${db}.events) ENGINE=MergeTree ORDER BY id`,
          listed,
        ],
        [
          `TABLE x (id UInt32, PROJECTION p (SELECT id WHERE id IN ${db}.events ORDER BY id)) ENGINE=MergeTree ORDER BY id`,
          listed,
        ],
        [
          `TABLE x (id UInt32, CONSTRAINT k CHECK id < (SELECT max(id) FROM ${db}.events)) ENGINE=MergeTree ORDER BY id`,
          uses,
        ],
        [
          `TABLE x (id UInt32, y UInt8 DEFAULT hasColumnInTable('${db}', 'events', 'id')) ENGINE=MergeTree ORDER BY id`,
          uses,
        ],
        [`TABLE x (id UInt32) ENGINE=Merge('${db}', '^ev')`, uses],
        // Every spelling that the server accepts.
        ...[
          "events",
          "'events'",
          '"events"',
          "`events`",
          "concat('ev', 'ents')",
          `${db}.events`,
          `'${db}.events'`,
          `\`${db}.events\``,
          `\`${db}\`.\`events\``,
          `${db}, events`,
          `'${db}', 'events'`,
          `\`${db}\`, "events"`,
          "currentDatabase(), events",
        ].map((args): [string, RegExp] => [
          `TABLE x ENGINE=Alias(${args})`,
          uses,
        ]),
        [`TABLE x AS remote('127.0.0.1', '${db}', 'events')`, uses],
        [`TABLE x AS merge('${db}', '^events$')`, uses],
        [`TABLE x AS view(SELECT id FROM ${db}.events)`, uses],
        [`TABLE x AS loop('${db}', 'events')`, uses],
        [`TABLE x AS mergeTreeIndex('${db}', 'events')`, uses],
        [source(`TABLE 'events' DB '${db}'`), uses],
        [source(`QUERY 'SELECT id FROM ${db}.events'`), uses],
        [
          source(`QUERY 'SELECT id FROM merge(\\'${db}\\', \\'^events$\\')'`),
          uses,
        ],
        [
          source(
            `TABLE 'source' DB '${db}' WHERE 'id IN (SELECT id FROM ${db}.events)'`,
          ),
          uses,
        ],
        [
          "WINDOW VIEW x ENGINE=Memory AS SELECT count(id) AS c FROM timed GROUP BY tumble(ts, INTERVAL '1' DAY) AS w SETTINGS allow_experimental_window_view = 1, allow_experimental_analyzer = 0",
          unclear,
        ],
      ];
      yield* p.command(
        "CREATE TABLE timed (id UInt32, ts DateTime) ENGINE=MergeTree ORDER BY id",
      );
      const drop = (sql: string) =>
        p.command(
          `DROP ${/^(DICTIONARY|TABLE)/.exec(sql)?.[0] ?? "VIEW"} x SYNC`,
        );
      // The oldest version needs a setting for Alias, which later ones may drop.
      const needed = (yield* p.rows(
        "SELECT name FROM system.settings WHERE name = 'allow_experimental_alias_table_engine'",
      )) as { name: string }[];
      const client = yield* connect(p.url);
      const impossible: string[] = [];
      const create = (sql: string) =>
        Effect.promise(() =>
          client
            .command({
              query: "CREATE " + sql,
              clickhouse_settings: Object.fromEntries(
                needed.map(({ name }) => [name, 1]),
              ),
            })
            .then(
              () => true,
              (error: Error) => {
                impossible.push(sql + "\n" + error.message);
                return false;
              },
            ),
        );
      for (const [sql, reason] of refused) {
        if (!(yield* create(sql))) continue;
        yield* p.exec(["migrate", "plan"], reason);
        yield* drop(sql);
      }
      // The oldest version cannot parse view() here, nor WHERE in a projection.
      // The newest has no window views, and refuses the other two functions and
      // most constraints with a table. Nothing else may be left out.
      expect(
        impossible.filter(
          (o) =>
            !/^(TABLE x AS (view|loop|mergeTreeIndex)\(|WINDOW VIEW|TABLE x \(id UInt32, (PROJECTION p \(SELECT id WHERE|CONSTRAINT k CHECK id (<|IN \w+\.events\))))/.test(
              o,
            ),
        ),
      ).toEqual([]);
      const { username, password } = new URL(p.url);
      yield* p.command(
        "CREATE " +
          // The server reads it to create the table below.
          source(
            `TABLE 'source' DB '${db}' USER '${username}' PASSWORD '${password}'`,
          ).replace(" x ", " lookup "),
      );
      // None of these can use the tables.
      for (const sql of [
        "VIEW x AS SELECT id FROM source",
        "MATERIALIZED VIEW x ENGINE=MergeTree ORDER BY id AS SELECT id FROM source",
        "TABLE x (events UInt32) ENGINE=Memory",
        `TABLE x (events UInt32, d Date DEFAULT events, CONSTRAINT k CHECK events IN (SELECT id FROM ${db}.source)) ENGINE=MergeTree ORDER BY events TTL d + INTERVAL 1 DAY DELETE WHERE events IN (1, 2)`,
        "TABLE x AS numbers(3)",
        "TABLE x ENGINE=Alias(source)",
        `TABLE x ENGINE=Alias(${db}.source)`,
        "TABLE x ENGINE=Alias(currentDatabase(), 'x.events')",
        source(`TABLE 'source' DB '${db}'`),
        source(`QUERY 'SELECT id FROM ${db}.source WHERE {condition}'`),
        `TABLE x (id UInt64) ENGINE=Dictionary('${db}.lookup')`,
        "DICTIONARY x (id UInt64) PRIMARY KEY id SOURCE(HTTP(URL 'http://127.0.0.1/events' FORMAT 'TSV')) LAYOUT(FLAT()) LIFETIME(0)",
        "TABLE x (id UInt32) ENGINE=URL('http://127.0.0.1/events', 'TSV')",
      ]) {
        expect(yield* create(sql), impossible.at(-1)).toBe(true);
        yield* p.exec(["migrate", "plan"]);
        yield* drop(sql);
      }
      // A hidden definition must reach the check too. The server hides one only
      // for a moment, so ask the same question about a table made up here.
      const seen = yield* proxy(p.url);
      yield* p.at(seen.url)(["migrate", "plan"]);
      const [query] = seen.sent(/NOT is_temporary/);
      const about = (sql: string) =>
        p.rows(
          query!.sql.replace(
            "system.tables",
            `(SELECT 'other' AS database, 'x' AS name, 'MergeTree' AS engine, '${sql}' AS create_table_query, 0 AS is_temporary)`,
          ),
        );
      expect(yield* about("")).toHaveLength(1);
      expect(yield* about("CREATE TABLE x")).toEqual([]);
      yield* p.apply(p.url);
      expect(yield* p.ids("events")).toEqual([2]);
    }),
  );

  it.effect(
    "plans a swap only once the view that replaced its table is gone",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        yield* p.addMigration(
          "view",
          "CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 YEAR TO events_new EMPTY AS SELECT id FROM events",
        );
        const apply = Effect.gen(function* () {
          const { confirmation } = yield* p.exec(["migrate", "plan"]);
          yield* p.exec(["migrate", "apply", "--confirm", confirmation]);
        });
        yield* apply;
        yield* p.addMigration("drop", "DROP VIEW mv");
        const path = yield* p.addMigration("swap", swap);
        yield* p.exec(["migrate", "plan"], /cannot cover that table yet/);
        yield* p.fs.remove(join(p.migrations, path), { recursive: true });
        yield* apply;
        yield* p.addMigration("swap", swap);
        yield* apply;
        expect(yield* p.ids("events_new")).toEqual([1]);
      }),
  );

  it.effect("refuses a swap of a table that a backfill has half filled", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("TRUNCATE TABLE events_new");
      yield* backfill(p);
      const faulty = yield* proxy(p.url, {
        rules: [
          { match: /^INSERT INTO events_new/, fault: memory, once: true },
        ],
      });
      yield* p.at(faulty.url)(
        ["backfill", "run", "copy", "--ingestion-paused"],
        /./,
      );
      yield* p.addMigration("swap", swap);
      yield* p.exec(
        ["migrate", "plan"],
        /Backfill copy has started and is not verified/,
      );
    }),
  );

  // A job that copied two of the three rows of raw into filled.
  const halfFilled = Effect.fn("Exchange.halfFilled")(function* () {
    const p = yield* project(
      [
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE raw (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE filled (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE spare (id UInt32) ENGINE=MergeTree ORDER BY id",
      ].join(";\n"),
    );
    yield* p.command("INSERT INTO raw VALUES (1), (2), (3)");
    yield* backfill(p);
    for (const file of ["backfill.json", "backfill.sql", "verify.sql"]) {
      const path = "backfills/copy/" + file;
      const text = yield* p.fs.readFileString(join(p.dir, path));
      yield* p.file(
        path,
        text
          .replaceAll("events_new", "filled")
          .replaceAll(/\bevents\b/g, "raw"),
      );
    }
    const begin = p.exec(
      "backfill run copy --ingestion-paused --batches 1".split(" "),
    );
    return { ...p, begin };
  });
  it.effect.each<readonly [string, readonly string[], string, "waits"?]>([
    [
      "renamed the table",
      ["RENAME TABLE filled TO v2"],
      "EXCHANGE TABLES events AND v2",
    ],
    [
      "renamed the table, and a later migration waits for the job",
      ["RENAME TABLE filled TO v2"],
      "EXCHANGE TABLES events AND v2",
      "waits",
    ],
    [
      "changed nothing, and the swap uses other tables",
      [],
      "EXCHANGE TABLES events AND events_new",
    ],
  ])(
    "refuses every swap while a job is unfinished: %s",
    ([, applied, pending, waits]) =>
      Effect.gen(function* () {
        const p = yield* halfFilled();
        yield* p.begin;
        for (const [i, sql] of applied.entries()) {
          yield* p.addMigration("applied" + i, sql);
          yield* p.apply(p.url);
        }
        yield* p.addMigration("swap", pending);
        if (waits) {
          const dir = yield* p.addMigration(
            "later",
            "CREATE TABLE later (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          yield* p.file(
            `migrations/${dir}/requires.json`,
            '{"backfill":"copy"}',
          );
        }
        yield* p.exec(
          ["migrate", "plan"],
          /Backfill copy has started and is not verified.* No swap can run/,
        );
        yield* p.exec(["migrate", "apply"], /./);
        expect(yield* p.ids("events")).toEqual([1]);
      }),
  );

  it.effect.each([
    [
      "with the view dropped",
      "DROP VIEW mv_new;\nEXCHANGE TABLES totals AND totals_new;\nDROP TABLE totals_new",
    ],
    ["with the view kept", "EXCHANGE TABLES totals AND totals_new"],
  ] as const)(
    "refuses a table that a job half filled through a view, %s",
    ([, pending]) =>
      Effect.gen(function* () {
        const p = yield* halfFilled();
        yield* p.addMigration(
          "totals",
          [
            "CREATE TABLE totals (id UInt32) ENGINE=MergeTree ORDER BY id",
            "CREATE TABLE totals_new (id UInt32) ENGINE=MergeTree ORDER BY id",
            "CREATE MATERIALIZED VIEW mv_new TO totals_new AS SELECT id FROM filled",
          ].join(";\n"),
        );
        yield* p.exec(["migrate", "apply"]);
        yield* p.command("INSERT INTO totals VALUES (1), (2), (3)");
        yield* p.begin;
        expect(yield* p.ids("totals_new")).toEqual([1, 2]);
        yield* p.addMigration("swap", pending);
        yield* p.exec(
          ["migrate", "plan"],
          /Backfill copy has started and is not verified/,
        );
        yield* p.exec(["migrate", "apply"], /./);
        yield* p.exec(resume);
        yield* p.apply(p.url);
        expect(yield* p.ids("totals")).toEqual([1, 2, 3]);
        yield* p.clean;
      }),
  );

  it.effect("covers a job without files with the approval", () =>
    Effect.gen(function* () {
      const p = yield* halfFilled();
      const files = join(p.dir, "backfills/copy");
      yield* p.addMigration("swap", "EXCHANGE TABLES events AND filled");
      const before = yield* p.exec(["migrate", "plan"]);
      expect(before.jobsWithoutFiles).toBeUndefined();
      yield* p.begin;
      yield* p.fs.rename(files, files + "_elsewhere");
      const plan = yield* p.exec(["migrate", "plan"]);
      expect(plan.jobsWithoutFiles).toEqual(["copy"]);
      expect(
        yield* Effect.promise(() => start(p, p.url, ["migrate", "plan"])),
      ).toMatch(/Backfill copy has started and is not verified/);
      // The approval from before the job does not cover it.
      const apply = ["migrate", "apply", "--confirm"];
      yield* p.exec([...apply, before.confirmation], /current approval/);
      expect(yield* p.ids("events")).toEqual([1]);
      yield* p.exec([...apply, plan.confirmation]);
      expect(yield* p.ids("events")).toEqual([1, 2]);
    }),
  );

  it.effect("lets a swap wait for a job that is only partly done", () =>
    Effect.gen(function* () {
      const p = yield* halfFilled();
      yield* p.begin;
      const dir = yield* p.addMigration(
        "swap",
        "EXCHANGE TABLES events AND filled",
      );
      yield* p.file(`migrations/${dir}/requires.json`, '{"backfill":"copy"}');
      yield* p.apply(p.url, /Waiting for verified backfill/);
      expect(yield* p.ids("events")).toEqual([1]);
      yield* p.exec("backfill resume copy --ingestion-paused".split(" "));
      yield* p.apply(p.url);
      expect(yield* p.ids("events")).toEqual([1, 2, 3]);
    }),
  );

  // The swap records its start and then looks for jobs. A job records its first
  // batch and then looks for migrations.
  it.effect.each([
    ["with its files", false],
    ["without its files", true],
  ] as const)(
    "stops a swap if a job started just before it, %s",
    ([, elsewhere]) =>
      Effect.gen(function* () {
        const p = yield* halfFilled();
        const dir = yield* p.addMigration(
          "swap",
          "EXCHANGE TABLES events AND filled",
        );
        const { confirmation } = yield* p.exec(["migrate", "plan"]);
        const slow = yield* hold(p.url, (sql) => STARTED.test(sql));
        const output = start(p, slow.url, [
          "migrate",
          "apply",
          "--confirm",
          confirmation,
        ]);
        yield* slow.waiting;
        yield* p.begin;
        const files = join(p.dir, "backfills/copy");
        if (elsewhere) yield* p.fs.rename(files, files + "_elsewhere");
        slow.release();
        const text = yield* Effect.promise(() => output);
        expect(text).toMatch(
          elsewhere
            ? /the approval does not cover it/
            : /Backfill copy has started and is not verified/,
        );
        expect(text).toContain("This statement was not sent");
        expect(slow.sent(EXCHANGE)).toEqual([]);
        expect(yield* p.phases(dir + "/migration.sql")).toEqual([
          "failed",
          "started",
        ]);
        if (elsewhere) yield* p.fs.rename(files + "_elsewhere", files);
        yield* p.exec(resume);
        yield* p.apply(p.url);
        expect(yield* p.ids("events")).toEqual([1, 2, 3]);
        yield* p.clean;
      }),
  );

  const phasesOf = (p: Effect.Success<ReturnType<typeof project>>) =>
    Effect.map(
      p.rows(
        `SELECT phase FROM ${p.journal}_backfills WHERE database_name = currentDatabase() ORDER BY phase`,
      ),
      (rows) => (rows as { phase: string }[]).map((r) => r.phase),
    );
  it.effect.each([
    ["one run", 1, 1],
    ["two runs at once", 2, 1],
    ["a version 2 job", 1, 2],
    ["a version 2 job with several workers", 1, 2, 3],
  ] as const)(
    "stops a job if a swap ran since it looked: %s",
    ([, runs, version, workers]) =>
      Effect.gen(function* () {
        const p = yield* halfFilled();
        let args = run;
        if (version === 2) {
          yield* p.addMigration(
            "view",
            "CREATE TABLE copied (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id;\nCREATE MATERIALIZED VIEW mv TO copied AS SELECT id, count() AS n FROM raw GROUP BY id",
          );
          yield* p.exec(["migrate", "apply"]);
          const made = yield* p.exec([
            ..."backfill create fill --view mv --from 0 --to 9 --batch-size 3 --strategy range".split(
              " ",
            ),
            ...(workers ? ["--concurrency", String(workers)] : []),
          ]);
          expect(made.spec.version).toBe(2);
          args = "backfill run fill --ingestion-paused".split(" ");
        }
        yield* p.addMigration(
          "swap",
          version === 2
            ? "EXCHANGE TABLES raw AND spare"
            : "EXCHANGE TABLES events AND filled",
        );
        const slow = [];
        for (let i = 0; i < runs; i++) {
          const held = yield* hold(p.url, (sql) => STARTED.test(sql));
          slow.push({ ...held, output: start(p, held.url, args) });
          yield* held.waiting;
        }
        yield* p.apply(p.url);
        for (const { release, output, sent } of slow) {
          release();
          const text = yield* Effect.promise(() => output);
          expect(text).toMatch(
            /A migration has run or started since this backfill began.*not sent/,
          );
          expect(sent(/^INSERT INTO (filled|copied)/)).toEqual([]);
        }
        const phases = yield* phasesOf(p);
        expect(phases.filter((x) => x !== "failed" && x !== "started")).toEqual(
          [],
        );
        expect(phases.filter((x) => x === "failed")).toHaveLength(
          phases.length / 2,
        );
        expect(yield* p.ids(version === 2 ? "copied" : "events")).toEqual([]);
      }),
  );

  it.effect("stops both if a job and a swap see each other", () =>
    Effect.gen(function* () {
      const p = yield* halfFilled();
      yield* p.addMigration("swap", "EXCHANGE TABLES events AND filled");
      const { confirmation } = yield* p.exec(["migrate", "plan"]);
      const job = yield* hold(p.url, (sql) => STARTED.test(sql));
      const jobOutput = start(p, job.url, run);
      yield* job.waiting;
      const swapping = yield* hold(
        p.url,
        (sql, started) => started && /^EXISTS TABLE .*_backfills/.test(sql),
      );
      const swapOutput = start(p, swapping.url, [
        "migrate",
        "apply",
        "--confirm",
        confirmation,
      ]);
      yield* swapping.waiting;
      job.release();
      expect(yield* Effect.promise(() => jobOutput)).toContain("not sent");
      swapping.release();
      expect(yield* Effect.promise(() => swapOutput)).toContain("not sent");
      expect(job.sent(/^INSERT INTO filled/)).toEqual([]);
      expect(swapping.sent(EXCHANGE)).toEqual([]);
      yield* p.exec(["migrate", "plan"], /Backfill copy has started/);
      expect((yield* p.exec(run)).state).toBe("verified");
      yield* p.apply(p.url);
      expect(yield* p.ids("events")).toEqual([1, 2, 3]);
      yield* p.clean;
    }),
  );

  const createFill = (p: Effect.Success<ReturnType<typeof halfFilled>>) =>
    p.exec(
      "backfill create fill --view mv --from 0 --to 4 --batch-size 2 --strategy range".split(
        " ",
      ),
    );
  // A version 2 job that copies raw into copied, in two batches.
  const secondVersion = Effect.fn("Exchange.secondVersion")(function* () {
    const p = yield* halfFilled();
    yield* p.addMigration(
      "view",
      [
        "CREATE TABLE copied (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE totals (id UInt32, n UInt64) ENGINE=MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW mv TO copied AS SELECT id, count() AS n FROM raw GROUP BY id",
      ].join(";\n"),
    );
    yield* p.exec(["migrate", "apply"]);
    yield* createFill(p);
    return p;
  });
  const runFill = "backfill run fill --ingestion-paused".split(" ");
  const refused = /history shows inserts that overlap or have no outcome/;

  const versions = [
    ["version 1", 1],
    ["version 2", 2],
  ] as const;
  // The job of either version that copies raw, and a swap of its destination.
  const jobOf = Effect.fn("Exchange.jobOf")(function* (version: 1 | 2) {
    const p = yield* version === 1 ? halfFilled() : secondVersion();
    const [name, table, original, write] =
      version === 1
        ? (["copy", "filled", "events", "copy/"] as const)
        : (["fill", "copied", "totals", "fill/v2/insert/"] as const);
    return {
      ...p,
      table,
      original,
      args: ["backfill", "run", name, "--ingestion-paused"],
      status: Effect.map(
        p.exec(["backfill", "status", name]),
        (status) => status.state as string,
      ),
      exchange: `EXCHANGE TABLES ${original} AND ${table}`,
      inserts: (sql: string) => sql.startsWith("INSERT INTO " + table),
      // What a version without checkOtherRuns can leave behind.
      other: (phases: string) =>
        p.command(
          `INSERT INTO ${p.journal}_backfills (project, path, digest, attempt, phase) SELECT project, path, digest, 'other', arrayJoin([${phases}]) FROM ${p.journal}_backfills WHERE database_name = currentDatabase() AND path = '${write}1' AND phase = 'succeeded'`,
        ),
    };
  });
  const looks = (sql: string, started: boolean) =>
    started && sql.includes("path IN ({batch:String}");
  const another = /Another run is or was working on this backfill.*not sent/;

  it.effect.each(versions)(
    "refuses a swap if a verified job has another insert: %s",
    ([, version]) =>
      Effect.gen(function* () {
        const p = yield* jobOf(version);
        yield* p.exec(p.args);
        yield* p.addMigration("swap", p.exchange);
        yield* p.exec(["migrate", "plan"]);
        for (const phases of ["'started'", "'succeeded'"]) {
          yield* p.other(phases);
          expect(yield* p.status).toBe("blocked");
          yield* p.exec(["migrate", "plan"], refused);
          yield* p.exec(["migrate", "apply"], /./);
        }
        // Without its files, only an approval can let the swap through.
        yield* p.fs.remove(join(p.dir, "backfills"), { recursive: true });
        expect(
          (yield* p.exec(["migrate", "plan"])).jobsWithoutFiles,
        ).toHaveLength(1);
      }),
  );

  it.effect("stops a swap if the job it waited for is running again", () =>
    Effect.gen(function* () {
      const p = yield* jobOf(1);
      const dir = yield* p.addMigration("swap", p.exchange);
      yield* p.file(`migrations/${dir}/requires.json`, '{"backfill":"copy"}');
      yield* p.exec(p.args);
      const { confirmation } = yield* p.exec(["migrate", "plan"]);
      const swapping = yield* hold(p.url, (sql) => STARTED.test(sql));
      const output = start(p, swapping.url, [
        "migrate",
        "apply",
        "--confirm",
        confirmation,
      ]);
      yield* swapping.waiting;
      yield* p.other("'started'");
      swapping.release();
      expect(yield* Effect.promise(() => output)).toMatch(refused);
      expect(swapping.sent(EXCHANGE)).toEqual([]);
      expect(yield* p.ids("events")).toEqual([1]);
    }),
  );

  it.effect.each(versions)(
    "inserts nothing if a run wakes up after another finished and a swap: %s",
    ([, version]) =>
      Effect.gen(function* () {
        const p = yield* jobOf(version);
        let starts = 0;
        const stalled = yield* hold(
          p.url,
          (sql) => STARTED.test(sql) && ++starts === 2,
        );
        const output = start(p, stalled.url, p.args);
        yield* stalled.waiting;
        expect((yield* p.exec(p.args)).state).toBe("verified");
        yield* p.addMigration("swap", p.exchange);
        yield* p.apply(p.url);
        const before = yield* p.ids(p.table);
        stalled.release();
        expect(yield* Effect.promise(() => output)).toMatch(another);
        expect(stalled.sent(({ sql }) => p.inserts(sql))).toHaveLength(1);
        expect(yield* p.ids(p.table)).toEqual(before);
        expect(yield* p.ids(p.original)).toEqual([1, 2, 3]);
        // The stopped batch does not make the job unfinished again.
        yield* p.addMigration("back", p.exchange);
        yield* p.apply(p.url);
      }),
  );

  it.effect.each(versions)(
    "writes no rows twice if two runs overlap: %s",
    ([, version]) =>
      Effect.gen(function* () {
        const p = yield* jobOf(version);
        const second = yield* hold(p.url, (sql) => STARTED.test(sql));
        const secondOutput = start(p, second.url, p.args);
        yield* second.waiting;
        const slow = yield* hold(p.url, p.inserts);
        const slowOutput = start(p, slow.url, p.args);
        yield* slow.waiting;
        second.release();
        expect(yield* Effect.promise(() => secondOutput)).toMatch(another);
        slow.release();
        expect(yield* Effect.promise(() => slowOutput)).toContain("verified");
        expect(yield* p.ids(p.table)).toEqual([1, 2, 3]);
        expect(yield* p.status).toBe("verified");
      }),
  );

  it.effect.each(versions)(
    "accepts two runs that check and finish a job at once: %s",
    ([, version]) =>
      Effect.gen(function* () {
        const p = yield* jobOf(version);
        // Version 2 also checks each batch. This is the last one.
        const last = version === 1 ? /\/verified"/ : /\/v2\/check\/1"/;
        const slow = yield* hold(p.url, (sql) => last.test(sql));
        const output = start(p, slow.url, p.args);
        yield* slow.waiting;
        expect((yield* p.exec(p.args)).state).toBe("verified");
        slow.release();
        expect(yield* Effect.promise(() => output)).toContain("verified");
        const rows = yield* p.rows(
          `SELECT path, count() AS n FROM ${p.journal}_backfills WHERE database_name = currentDatabase() AND phase = 'verified' GROUP BY path HAVING n > 1 ORDER BY path`,
        );
        expect(rows).toHaveLength(version);
        expect(yield* p.ids(p.table)).toEqual([1, 2, 3]);
        expect(yield* p.status).toBe("verified");
        yield* p.addMigration("swap", p.exchange);
        yield* p.apply(p.url);
        expect(yield* p.ids(p.original)).toEqual([1, 2, 3]);
      }),
  );

  it.effect.each(versions)(
    "continues a job after two runs that stopped each other: %s",
    ([, version]) =>
      Effect.gen(function* () {
        const p = yield* jobOf(version);
        // Both record their start before either looks, and the first one records
        // that it stopped only after the second one has looked.
        const second = yield* holdAt(p.url, [
          (sql) => STARTED.test(sql),
          looks,
        ]);
        const secondOutput = start(p, second.url, p.args);
        const [secondStarts, secondLooks] = second.points;
        yield* secondStarts!.waiting;
        const first = yield* holdAt(p.url, [
          looks,
          (sql) => sql.includes('"phase":"failed"'),
        ]);
        const firstOutput = start(p, first.url, p.args);
        const [firstLooks, firstStops] = first.points;
        yield* firstLooks!.waiting;
        secondStarts!.release();
        yield* secondLooks!.waiting;
        firstLooks!.release();
        yield* firstStops!.waiting;
        secondLooks!.release();
        expect(yield* Effect.promise(() => secondOutput)).toMatch(another);
        firstStops!.release();
        expect(yield* Effect.promise(() => firstOutput)).toMatch(another);
        expect(yield* p.ids(p.table)).toEqual([]);
        expect((yield* p.exec(p.args)).state).toBe("verified");
        expect(yield* p.ids(p.table)).toEqual([1, 2, 3]);
      }),
  );

  it.effect.each([
    ["version 1", 1],
    ["version 2", 2],
  ] as const)(
    "starts a job afresh if a migration changed its tables as it began: %s",
    ([, version]) =>
      Effect.gen(function* () {
        const p = yield* version === 1 ? halfFilled() : secondVersion();
        const [args, table] =
          version === 1 ? [run, "filled"] : [runFill, "copied"];
        yield* p.addMigration("column", "ALTER TABLE raw ADD COLUMN x UInt8");
        // A version 1 job depends on the columns of its destination.
        if (version === 1)
          yield* p.addMigration(
            "other",
            "ALTER TABLE filled ADD COLUMN x UInt8",
          );
        if (version === 1)
          yield* p.file(
            "backfills/copy/backfill.sql",
            (yield* p.fs.readFileString(
              join(p.dir, "backfills/copy/backfill.sql"),
            )).replace("INTO filled", "INTO filled (id)"),
          );
        const job = yield* hold(p.url, (sql) => STARTED.test(sql));
        const output = start(p, job.url, args);
        yield* job.waiting;
        yield* p.apply(p.url);
        job.release();
        expect(yield* Effect.promise(() => output)).toContain("not sent");
        // It still counts as started.
        const dir = yield* p.addMigration("swap", swap);
        yield* p.exec(["migrate", "plan"], /has started and is not verified/);
        yield* p.fs.remove(join(p.migrations, dir), { recursive: true });
        // The files of this one hold the definitions from before.
        if (version === 2) {
          yield* p.exec(args, /raw changed after.*create the job again/);
          yield* p.fs.remove(join(p.dir, "backfills/fill"), {
            recursive: true,
          });
          yield* createFill(p);
        }
        // Its destination must be empty again.
        yield* p.command(`INSERT INTO ${table} (id) VALUES (9)`);
        yield* p.exec(args, /empty isolated destination/);
        yield* p.command(`TRUNCATE TABLE ${table}`);
        expect((yield* p.exec(args)).state).toBe("verified");
        expect(yield* p.ids(table)).toEqual([1, 2, 3]);
      }),
  );

  it.effect("continues a job after a migration that landed as it began", () =>
    Effect.gen(function* () {
      const p = yield* halfFilled();
      yield* p.addMigration("other", "ALTER TABLE spare ADD COLUMN x UInt8");
      const job = yield* hold(p.url, (sql) => STARTED.test(sql));
      const output = start(p, job.url, run);
      yield* job.waiting;
      yield* p.apply(p.url);
      job.release();
      expect(yield* Effect.promise(() => output)).toContain("not sent");
      expect((yield* p.exec(run)).state).toBe("verified");
      expect(yield* p.ids("filled")).toEqual([1, 2, 3]);
    }),
  );

  it.effect.each([
    ["migrations", "EXISTS TABLE", memory, false],
    ["migrations, or say that it stopped", "EXISTS TABLE", memory, true],
    ["other runs", "SELECT path, digest, attempt", memory, false],
    [
      "other runs because the answer is old",
      "SELECT path, digest, attempt",
      { status: 200, body: "" },
      false,
    ],
  ] as const)(
    "sends no batch if it cannot look for %s",
    ([, read, fault, silent]) =>
      Effect.gen(function* () {
        const p = yield* halfFilled();
        let started = false;
        const faulty = yield* proxy(p.url, {
          rules: [
            {
              match: ({ sql }) => {
                const hit = started && sql.startsWith(read);
                started ||= STARTED.test(sql);
                return hit;
              },
              fault,
            },
            ...(silent ? [{ match: /"phase":"failed"/, fault: memory }] : []),
          ],
        });
        yield* p.at(faulty.url)(
          run,
          silent
            ? /stays uncertain/
            : /Cannot read the (migration journal|history of this backfill) again.*not sent/,
        );
        expect(faulty.sent(/^INSERT INTO filled/)).toEqual([]);
        expect(yield* phasesOf(p)).toEqual(
          silent ? ["started"] : ["failed", "started"],
        );
        if (silent) yield* p.exec(run, /./);
        else expect((yield* p.exec(run)).state).toBe("verified");
        expect(yield* p.ids("filled")).toEqual(silent ? [] : [1, 2, 3]);
      }),
  );

  it.effect("waits for a job that has not started, verifies it and swaps", () =>
    Effect.gen(function* () {
      const p = yield* halfFilled();
      const dir = yield* p.addMigration(
        "swap",
        "EXCHANGE TABLES events AND filled;\nDROP TABLE filled",
      );
      yield* p.file(`migrations/${dir}/requires.json`, '{"backfill":"copy"}');
      yield* p.apply(p.url, /Waiting for verified backfill/);
      const seen = yield* proxy(p.url);
      expect((yield* p.at(seen.url)(run)).state).toBe("verified");
      expect(seen.sent(/^INSERT INTO filled/)).toHaveLength(2);
      // Running it again does not make it unfinished.
      expect((yield* p.exec(run)).state).toBe("verified");
      yield* p.apply(p.url);
      expect(yield* p.ids("events")).toEqual([1, 2, 3]);
      yield* p.clean;
    }),
  );

  it.effect("swaps after a verified job, also if it needs another check", () =>
    Effect.gen(function* () {
      const p = yield* halfFilled();
      yield* p.exec(run);
      yield* p.addMigration("column", "ALTER TABLE filled ADD COLUMN x UInt8");
      yield* p.apply(p.url);
      expect((yield* p.exec(["backfill", "status", "copy"])).state).toBe(
        "needs verification",
      );
      yield* p.addMigration("swap", "EXCHANGE TABLES events AND events_new");
      yield* p.apply(p.url);
      yield* p.exec("backfill reverify copy --ingestion-paused".split(" "));
      yield* p.addMigration("again", "EXCHANGE TABLES spare AND filled");
      yield* p.apply(p.url);
      expect(yield* p.ids("spare")).toEqual([1, 2, 3]);
      yield* p.clean;
    }),
  );

  it.effect("finds a half filled table behind a job that has not started", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE spare (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("TRUNCATE TABLE events_new");
      yield* backfill(p);
      yield* p.fs.makeDirectory(join(p.dir, "backfills/other"));
      for (const file of ["backfill.json", "backfill.sql", "verify.sql"])
        yield* p.file(
          "backfills/other/" + file,
          (yield* p.fs.readFileString(
            join(p.dir, "backfills/copy", file),
          )).replaceAll("events_new", "spare"),
        );
      let inserts = 0;
      const faulty = yield* proxy(p.url, {
        rules: [
          {
            match: ({ sql }) =>
              sql.startsWith("INSERT INTO events_new") && ++inserts === 2,
            fault: memory,
          },
        ],
      });
      yield* p.at(faulty.url)(
        ["backfill", "run", "copy", "--ingestion-paused"],
        /./,
      );
      expect(inserts).toBe(2);
      const path = yield* p.addMigration("swap", swap);
      for (const job of ["other", "copy"]) {
        const dir = yield* p.addMigration(
          "after_" + job,
          `CREATE TABLE after_${job} (id UInt32) ENGINE=MergeTree ORDER BY id`,
        );
        yield* p.file(
          `migrations/${dir}/requires.json`,
          JSON.stringify({ backfill: job }),
        );
      }
      const reason = new RegExp(path + ".*replaces a table of backfill copy");
      yield* p.exec(["migrate", "plan"], reason);
      yield* p.exec(["migrate", "apply"], /./);
      expect(yield* p.ids("events")).toEqual([1]);
    }),
  );

  it.effect("continues a migration that waited for a backfill", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("TRUNCATE TABLE events_new");
      yield* backfill(p);
      const dir = yield* p.addMigration("swap", swap + ";\n" + rename);
      const requires = JSON.stringify({ backfill: "copy" });
      yield* p.file(`migrations/${dir}/requires.json`, requires);
      yield* p.exec(["backfill", "run", "copy", "--ingestion-paused"]);
      expect(
        (yield* p.exec(["migrate", "plan"])).blocker ?? undefined,
      ).toBeUndefined();
      const faulty = yield* proxy(p.url, {
        rules: [
          {
            match: /#00000002"[^]*"phase":"started"/,
            fault: memory,
            once: true,
          },
        ],
      });
      yield* p.apply(faulty.url, /./);
      yield* p.apply(faulty.url);
      expect(faulty.sent(EXCHANGE)).toHaveLength(1);
      expect(yield* p.ids("events_old")).toEqual([1]);
      yield* p.clean;

      // Another migration cannot wait for the same job after a swap.
      const next = yield* p.addMigration(
        "back",
        "EXCHANGE TABLES events AND events_old",
      );
      const later = yield* p.addMigration("later", "DROP TABLE events_old");
      yield* p.file(`migrations/${later}/requires.json`, requires);
      yield* p.exec(
        ["migrate", "plan"],
        new RegExp(next + ".*replaces a table of backfill copy", "s"),
      );
    }),
  );

  if (!process.env.CLICKBOX_E2E_URL)
    it.effect("needs an Atomic database before any statement runs", () =>
      Effect.gen(function* () {
        const p = yield* emptyProject;
        const name = "cb_ordinary_" + crypto.randomUUID().replaceAll("-", "");
        const admin = yield* connect(p.url);
        yield* Effect.acquireRelease(
          Effect.promise(() =>
            admin.command({
              query: "CREATE DATABASE " + name + " ENGINE = Ordinary",
              clickhouse_settings: { allow_deprecated_database_ordinary: 1 },
            }),
          ),
          () =>
            Effect.promise(() =>
              admin.command({ query: "DROP DATABASE " + name }),
            ),
        );
        const target = new URL(p.url);
        target.pathname = "/" + name;
        yield* p.addMigration(
          "all",
          "CREATE TABLE a (id UInt32) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE b (id UInt32) ENGINE=MergeTree ORDER BY id;\nEXCHANGE TABLES a AND b",
        );
        for (const command of ["plan", "apply"])
          yield* clickboxJson(
            ["migrate", command, p.migrations],
            target.href,
            /only supported in Atomic databases/,
            p.cwd,
          );
        expect(
          yield* p.rows(
            `SELECT name FROM system.tables WHERE database = '${name}'`,
          ),
        ).toEqual([]);
      }),
    );
});
