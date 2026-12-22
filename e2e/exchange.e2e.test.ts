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
          ["migrate", "apply", "--confirm", confirmation],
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
        expect(
          yield* p.exec(["migrate", "resolve", sent.queryId!]),
        ).toMatchObject({ rejected: true });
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

  it.effect("stops for an unmanaged view only if it could notice", () =>
    Effect.gen(function* () {
      const p = yield* project();
      yield* p.command("CREATE VIEW reader AS SELECT id FROM events");
      yield* p.addMigration("swap", swap);
      yield* p.apply(p.url);
      expect(yield* p.ids("reader")).toEqual([2]);

      const other = yield* project(
        "CREATE TABLE events_new (id UInt64) ENGINE=MergeTree ORDER BY id",
      );
      yield* other.command("CREATE VIEW reader AS SELECT id FROM events_new");
      yield* other.addMigration("swap", swap);
      yield* other.exec(["migrate", "plan"], /reader reads events_new/);

      const parts = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree PARTITION BY id ORDER BY id",
      );
      yield* parts.command(
        "CREATE VIEW reader AS SELECT _partition_value FROM events_new",
      );
      yield* parts.addMigration("swap", swap);
      yield* parts.exec(["migrate", "plan"], /reader reads events_new/);
      yield* parts.command("DROP VIEW reader");
      yield* parts.exec(["migrate", "plan"]);

      const checked = yield* project(
        "CREATE TABLE events_new (id UInt32, CONSTRAINT c CHECK id > 0) ENGINE=MergeTree ORDER BY id",
      );
      yield* checked.command(
        "CREATE TABLE source (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* checked.command(
        "CREATE MATERIALIZED VIEW writer TO events AS SELECT id FROM source",
      );
      yield* checked.addMigration("swap", swap);
      yield* checked.exec(["migrate", "plan"], /writer writes into events/);

      // The two defaults look the same once decoded.
      const binary = yield* fixture;
      yield* binary.addMigration(
        "tables",
        ["FF", "FE"]
          .map(
            (byte, i) =>
              `CREATE TABLE ${"ab"[i]} (id UInt32, v String DEFAULT '\\x${byte}') ENGINE=MergeTree ORDER BY id`,
          )
          .join(";\n"),
      );
      yield* binary.exec(["migrate", "apply"]);
      yield* binary.command("CREATE VIEW reader AS SELECT v FROM a");
      yield* binary.addMigration("swap", "EXCHANGE TABLES a AND b");
      yield* binary.exec(["migrate", "plan"], /reader reads a/);

      const column = yield* project(
        "CREATE TABLE events_new (id UInt32, n UInt8) ENGINE=MergeTree ORDER BY id",
      );
      yield* column.command(
        `CREATE VIEW reader AS SELECT 1 AS id WHERE hasColumnInTable('${column.database}', 'events', 'n')`,
      );
      yield* column.addMigration("swap", swap);
      yield* column.exec(["migrate", "plan"], /reader reads events/);

      const merging = yield* fixture;
      yield* merging.addMigration(
        "tables",
        "CREATE TABLE a (id UInt32, n UInt32) ENGINE=ReplacingMergeTree ORDER BY id;\nCREATE TABLE b (id UInt32, n UInt32) ENGINE=ReplacingMergeTree ORDER BY (n, id)",
      );
      yield* merging.exec(["migrate", "apply"]);
      yield* merging.command("CREATE VIEW reader AS SELECT * FROM a FINAL");
      yield* merging.addMigration("swap", "EXCHANGE TABLES a AND b");
      yield* merging.exec(["migrate", "plan"], /reader reads a/);

      const index = yield* project();
      // With currentDatabase(), these views would also stop tests in parallel.
      yield* index.command(
        `CREATE VIEW reader AS SELECT id FROM mergeTreeIndex('${index.database}', events)`,
      );
      yield* index.addMigration("swap", swap);
      yield* index.exec(["migrate", "plan"], /reader depends on the keys/);
      yield* index.command("DROP VIEW reader");
      yield* index.command(
        `CREATE VIEW reader AS SELECT id FROM mergeTreeIndex('${index.database}', concat('ev', 'ents'))`,
      );
      yield* index.exec(["migrate", "plan"], /reader/);
      yield* index.command("DROP VIEW reader");
      yield* index.command(
        `CREATE VIEW reader AS WITH 'events' AS t SELECT id FROM mergeTreeIndex('${index.database}', t)`,
      );
      yield* index.exec(["migrate", "plan"], /reader/);
      yield* index.command("DROP VIEW reader");
      yield* index.command(
        "CREATE VIEW reader AS SELECT id FROM events WHERE id = 1 SETTINGS force_primary_key = 1",
      );
      yield* index.exec(["migrate", "plan"], /reader depends on the keys/);
      // The setting also reaches the table through another view.
      yield* index.command("DROP VIEW reader");
      yield* index.command("CREATE VIEW inner_v AS SELECT id FROM events");
      yield* index.exec(["migrate", "plan"]);
      yield* index.command(
        "CREATE VIEW outer_v AS SELECT id FROM inner_v WHERE id = 1 SETTINGS force_primary_key = 1",
      );
      yield* index.exec(["migrate", "plan"], /outer_v depends on the keys/);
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

  it.effect("continues a migration that waited for a backfill", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events_new (id UInt32) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.command("TRUNCATE TABLE events_new");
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
