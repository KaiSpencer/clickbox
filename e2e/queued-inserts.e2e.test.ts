import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import {
  type ClickHouseClient,
  type ClickHouseSettings,
  createClient,
  type ExecParams,
} from "@clickhouse/client";
import { command, insert, query } from "clickbox";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { insertOutcome } from "@clickbox/migrations/attempt";
import { Effect } from "effect";
import { clickboxJson } from "./fixtures.ts";
import {
  createUsers,
  database,
  fixture,
  role,
  serverTests,
  since,
} from "./server.ts";

// A table with async_insert = 1 queues the rows of an INSERT, also when the
// request says async_insert = 0. An account that does not wait then gets a
// success before ClickHouse has checked or written them.
const QUEUES = "ENGINE=MergeTree ORDER BY id SETTINGS async_insert = 1";
const SMALL = `(id UInt64, CONSTRAINT small CHECK id < 10) ${QUEUES}`;
const flushAfter = (ms: number) => ({
  async_insert_use_adaptive_busy_timeout: 0 as const,
  async_insert_busy_timeout_min_ms: ms,
  async_insert_busy_timeout_max_ms: ms,
});
const impatient = { wait_for_async_insert: 0 as const, ...flushAfter(1_000) };
const withSettings = (url: string, settings: Record<string, number>) => {
  const target = new URL(url);
  for (const [name, value] of Object.entries(settings))
    target.searchParams.set("clickhouse_setting_" + name, String(value));
  return target.href;
};
// The test writes out the queue itself, so nothing depends on the time.
const held = { wait_for_async_insert: 0 as const, ...flushAfter(60_000) };
const flush = (client: ClickHouseClient) =>
  client.command({ query: "SYSTEM FLUSH ASYNC INSERT QUEUE" });
const ids = query("SELECT id FROM t ORDER BY id", {});

serverTests("Tables that queue inserts", (it) => {
  const opened = (url: string, clickhouse_settings: ClickHouseSettings = {}) =>
    Effect.acquireRelease(
      Effect.sync(() => createClient({ url, clickhouse_settings })),
      (client) => Effect.promise(() => client.close()),
    );
  const runtime = (table: string, settings: ClickHouseSettings = impatient) =>
    Effect.gen(function* () {
      const { url, seed } = yield* database;
      yield* seed(["CREATE TABLE t " + table]);
      return yield* opened(url, settings);
    });

  it.effect("insert(), a writer and command() wait until rows are stored", () =>
    Effect.gen(function* () {
      const client = yield* runtime(SMALL);
      const batch = insert("t", ["id"]);
      const one = command("INSERT INTO t SELECT {id:UInt64}", { id: "UInt64" });
      const sends: ((id: bigint) => Promise<void>)[] = [
        (id) => batch.insert(client, [{ id }]),
        async (id) => {
          const writer = batch.writer(client, { onBatchFailed: () => {} });
          await writer.write([{ id }]);
          await writer.close();
        },
        (id) => one.execute(client, { id }),
      ];
      yield* Effect.promise(async () => {
        for (const [i, send] of sends.entries()) {
          await send(BigInt(i));
          expect(await ids.run(client, {})).toHaveLength(i + 1);
          // Nobody would hear that these rows were dropped.
          await expect(send(100n)).rejects.toThrow();
        }
      });
    }),
  );

  it.effect("deduplicates as a table that does not queue", () =>
    Effect.gen(function* () {
      const window = "non_replicated_deduplication_window = 100";
      for (const table of [
        `(id UInt64) ENGINE=MergeTree ORDER BY id SETTINGS ${window}`,
        `(id UInt64) ${QUEUES}, ${window}`,
      ]) {
        const client = yield* runtime(table);
        // The server gets each request twice, as after a proxy's retry.
        const twice: ClickHouseClient = Object.assign(Object.create(client), {
          exec: async (request: ExecParams & { values: Readable }) => {
            const body = await buffer(request.values);
            const send = () =>
              client.exec({
                ...request,
                values: Readable.from([body], { objectMode: false }),
              });
            await buffer((await send()).stream);
            return send();
          },
        });
        yield* Effect.promise(async () => {
          // An equal batch has a token of its own, so it is kept.
          for (const batches of [1, 2]) {
            const writer = insert("t", ["id"]).writer(twice, {
              onBatchFailed: () => {},
            });
            await writer.write([{ id: 1n }]);
            await writer.close();
            expect(await ids.run(client, {}), table).toHaveLength(batches);
          }
        });
      }
    }),
  );

  // Clickbox does not send the rows again, so they arrive once.
  it.effect("fails insert() if the wait times out before the rows arrive", () =>
    Effect.gen(function* () {
      const client = yield* runtime(SMALL, {
        ...held,
        wait_for_async_insert_timeout: 1,
      });
      yield* Effect.promise(async () => {
        await expect(
          insert("t", ["id"]).insert(client, [{ id: 1n }]),
        ).rejects.toMatchObject({ _tag: "DatabaseRejected" });
        expect(await ids.run(client, {})).toEqual([]);
        await flush(client);
        expect(await ids.run(client, {})).toEqual([{ id: 1n }]);
      });
    }),
  );

  it.effect.skipIf(!createUsers)(
    "names the setting if the account may not wait for insert()",
    () =>
      Effect.gen(function* () {
        const { url, seed, name } = yield* database;
        yield* seed(["CREATE TABLE t " + SMALL]);
        const account = yield* role(url, [`ALL ON ${name}.*`]);
        yield* seed([
          `ALTER USER ${account.name} SETTINGS wait_for_async_insert = 0 READONLY`,
        ]);
        const client = yield* opened(account.url);
        yield* Effect.promise(async () => {
          await expect(
            insert("t", ["id"]).insert(client, [{ id: 1n }]),
          ).rejects.toMatchObject({
            _tag: "DatabaseRejected",
            message: expect.stringContaining("wait_for_async_insert"),
          });
          expect(await ids.run(client, {})).toEqual([]);
        });
      }),
  );

  // Older versions could send an insert that was queued without waiting. The
  // query log shows it as finished, whatever became of its rows.
  it.effect("takes only an insert that was written as proof", () =>
    Effect.gen(function* () {
      const { url, seed } = yield* database;
      yield* seed(["CREATE TABLE t " + SMALL]);
      const client = yield* opened(url);
      const send = (values: string, settings: ClickHouseSettings) => {
        const id = randomUUID();
        return Effect.promise(async () => {
          await client
            .command({
              query: "INSERT INTO t " + values,
              query_id: id,
              clickhouse_settings: { async_insert: 0, ...settings },
            })
            .catch(() => {});
          return id;
        });
      };
      const wait = { wait_for_async_insert: 1, ...flushAfter(500) } as const;
      const late = {
        ...wait,
        ...flushAfter(3_000),
        wait_for_async_insert_timeout: 1,
      };
      const direct = { ...impatient, async_insert_max_data_size: "0" };
      const attempts = [
        ["written", yield* send("VALUES (1)", direct)],
        ["written after waiting", yield* send("VALUES (2)", wait)],
        ["not waited for", yield* send("VALUES (3)", impatient)],
        ["refused, not waited for", yield* send("VALUES (100)", impatient)],
        ["refused", yield* send("VALUES (100)", wait)],
        ["timed out", yield* send("VALUES (4)", late)],
        [
          "refused, not waited for in its SQL",
          yield* send("SETTINGS wait_for_async_insert=0 VALUES (100)", wait),
        ],
        // The log can leave out what tells them apart.
        [
          "refused, no settings",
          yield* send("VALUES (100)", { ...impatient, log_query_settings: 0 }),
        ],
        [
          "refused, no counters",
          yield* send("VALUES (100)", { ...impatient, log_profile_events: 0 }),
        ],
        [
          "written, no settings",
          yield* send("VALUES (6)", { ...direct, log_query_settings: 0 }),
        ],
        [
          "written, no counters",
          yield* send("VALUES (7)", { ...wait, log_profile_events: 0 }),
        ],
      ] as const;
      // Queued since 26.10 only.
      const select = yield* send("SELECT 5", impatient);
      yield* Effect.promise(async () => {
        await client.command({ query: "SYSTEM FLUSH LOGS query_log" });
      });
      const proves = (attempt: string) =>
        insertOutcome(attempt, "t").pipe(
          Effect.isSuccess,
          Effect.provide(Database.borrow(client)),
        );
      const proved: string[] = [];
      for (const [name, attempt] of attempts)
        if (yield* proves(attempt)) proved.push(name);
      expect(proved).toEqual([
        "written",
        "written after waiting",
        "written, no settings",
        "written, no counters",
      ]);
      expect(yield* proves(select)).toBe(
        !(yield* Effect.provide(
          Effect.flatMap(Database, (db) => since(db.rows, "26.10")),
          Database.borrow(client),
        )),
      );
    }),
  );

  // The tooling never lets ClickHouse queue its rows, so it does not wait
  // either. This wait would time out before the flush.
  const never = {
    wait_for_async_insert: 0,
    ...flushAfter(60_000),
    wait_for_async_insert_timeout: 1,
  };
  const tooling = Effect.gen(function* () {
    const p = yield* fixture;
    const url = withSettings(p.url, never);
    const cmd = (args: string[], failure?: RegExp) =>
      clickboxJson(
        [...args, p.migrations],
        url,
        failure,
        p.cwd,
      ) as Effect.Effect<any, unknown>;
    const apply = Effect.gen(function* () {
      const { confirmation } = yield* cmd(["migrate", "plan"]);
      yield* cmd([
        "migrate",
        "apply",
        ...(confirmation ? ["--confirm", confirmation] : []),
      ]);
    });
    return { ...p, url, cmd, apply };
  });

  it.effect("writes a seed at once and notices refused rows", () =>
    Effect.gen(function* () {
      const p = yield* tooling;
      yield* p.addMigration(
        "t",
        `CREATE TABLE t (id UInt64, db String DEFAULT currentDatabase(), CONSTRAINT small CHECK id < 10 OR db != '${p.database}') ${QUEUES}`,
      );
      yield* p.addMigration("good", "INSERT INTO t (id) VALUES (1)");
      yield* p.cmd(["migrate", "apply"]);
      expect(yield* p.rows("SELECT toUInt32(id) AS id, db FROM t")).toEqual([
        { id: 1, db: p.database },
      ]);
      // The offline replay has another database name, so it accepts this row.
      yield* p.addMigration("bad", "INSERT INTO t (id) VALUES (100)");
      yield* p.cmd(
        ["migrate", "apply"],
        /Unknown outcome .*VIOLATED_CONSTRAINT/,
      );
      expect(yield* p.cmd(["migrate", "status"])).toMatchObject({ pending: 1 });
    }),
  );

  // Every rule about recovery relies on this. The server can set the default of
  // all tables, so the journals can queue rows too.
  it.effect("reads a journal row as soon as it was appended", () =>
    Effect.gen(function* () {
      const p = yield* tooling;
      yield* p.command(
        `ALTER TABLE ${p.journal} MODIFY SETTING async_insert = 1`,
      );
      yield* p.addMigration("t", "CREATE TABLE t " + SMALL);
      yield* p.addMigration("seed", "INSERT INTO t VALUES (1)");
      yield* p.cmd(["migrate", "apply"]);
      expect(yield* p.cmd(["migrate", "status"])).toMatchObject({ pending: 0 });
      // It would add the row again if it did not find its own journal rows.
      yield* p.cmd(["migrate", "apply"]);
      expect(yield* p.rows("SELECT toUInt32(id) AS id FROM t")).toEqual([
        { id: 1 },
      ]);
    }),
  );

  // docs/rebuilds.md tells the user to write out the queue before the copy.
  it.effect("loses rows that are still queued when two tables swap", () =>
    Effect.gen(function* () {
      const { url, seed } = yield* database;
      const plain = "(id UInt64) ENGINE=MergeTree ORDER BY id";
      yield* seed(["CREATE TABLE t " + plain, "CREATE TABLE t_new " + plain]);
      const client = yield* opened(url, held);
      const send = (value: number) =>
        client.command({
          query: `INSERT INTO t VALUES (${value})`,
          clickhouse_settings: { async_insert: 1 },
        });
      const other = query("SELECT id FROM t_new", {});
      const flushed = query(
        "SELECT toString(status) AS status FROM system.asynchronous_insert_log WHERE database = currentDatabase() ORDER BY event_time_microseconds",
        {},
      );
      yield* Effect.promise(async () => {
        await send(1);
        await flush(client);
        expect(await ids.run(client, {})).toEqual([{ id: 1n }]);
        await send(2);
        await client.command({ query: "EXCHANGE TABLES t AND t_new" });
        await flush(client).catch(() => {});
        await client.command({
          query: "SYSTEM FLUSH LOGS asynchronous_insert_log",
        });
        // Both inserts have ended, so no row can arrive later.
        expect(await flushed.run(client, {})).toEqual([
          { status: "Ok" },
          { status: "FlushError" },
        ]);
        expect(await ids.run(client, {})).toEqual([]);
        expect(await other.run(client, {})).toEqual([{ id: 1n }]);
      });
    }),
  );

  it.effect("copies a rebuild and a backfill into such a table", (ctx) =>
    Effect.gen(function* () {
      const { cmd, apply, ...p } = yield* tooling;
      if (!(yield* since(p.rows, "26.10")))
        return ctx.skip("ClickHouse queues INSERT … SELECT since 26.10");
      yield* p.command("INSERT INTO events SELECT number FROM numbers(4)");
      yield* p.addMigration(
        "counts",
        `CREATE TABLE counts (id UInt32, n UInt64) ${QUEUES};\n` +
          "CREATE MATERIALIZED VIEW counts_mv TO counts AS SELECT id, count() AS n FROM events GROUP BY id",
      );
      yield* apply;
      yield* cmd(
        "backfill create job --view counts_mv --from 0 --to 4 --batch-size 2".split(
          " ",
        ),
      );
      expect(
        yield* cmd(["backfill", "run", "job", "--ingestion-paused"]),
      ).toMatchObject({ state: "verified" });
      expect(
        yield* p.rows("SELECT toUInt32(count()) AS n FROM counts"),
      ).toEqual([{ n: 4 }]);
      yield* p.addMigration("drop", "DROP VIEW counts_mv");
      yield* p.addMigration(
        "rebuild",
        `CREATE TABLE events_new (id UInt32) ${QUEUES};\n` +
          "INSERT INTO events_new (id) SELECT id FROM events;\n" +
          "EXCHANGE TABLES events AND events_new;\n" +
          "RENAME TABLE events_new TO events_old_1",
      );
      // It stops there until the rows are copied.
      const { confirmation } = yield* cmd(["migrate", "plan"]);
      yield* cmd(
        ["migrate", "apply", "--confirm", confirmation],
        /2 statements applied/,
      );
      expect(
        yield* cmd(["rebuild", "run", "events", "--ingestion-paused"]),
      ).toMatchObject({ state: "verified" });
    }),
  );

  it.effect.skipIf(!createUsers)(
    "stops before it writes if the account may not wait",
    () =>
      Effect.gen(function* () {
        const p = yield* fixture;
        yield* p.addMigration("t", "CREATE TABLE t " + SMALL);
        yield* p.addMigration("seed", "INSERT INTO t VALUES (1)");
        for (const value of [0, 1]) {
          const account = yield* role(p.url, [
            `ALL ON ${p.database}.*`,
            "ALL ON clickbox.*",
            "SELECT ON system.*",
          ]);
          yield* p.command(
            `ALTER USER ${account.name} SETTINGS wait_for_async_insert = ${value} READONLY`,
          );
          const apply = (failure?: RegExp) =>
            clickboxJson(
              ["migrate", "apply", p.migrations],
              account.url,
              failure,
              p.cwd,
            );
          if (value) yield* apply();
          else {
            yield* apply(/wait_for_async_insert/);
            expect(yield* p.rows("EXISTS TABLE t")).toEqual([{ result: 0 }]);
          }
        }
        expect(yield* p.rows("SELECT toUInt32(id) AS id FROM t")).toEqual([
          { id: 1 },
        ]);
      }),
  );
});
