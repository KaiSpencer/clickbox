import { createClient } from "@clickhouse/client";
import { insert, query } from "clickbox";
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { connect, baseUrl, database, serverTests } from "./server.ts";

// A long queue window keeps concurrent calls in one flush on a slow server.
// The client also asks not to wait, which an async insert must override.
const queue = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      createClient({
        url,
        clickhouse_settings: {
          wait_for_async_insert: 0,
          async_insert_use_adaptive_busy_timeout: 0,
          async_insert_busy_timeout_max_ms: 2_000,
        },
      }),
    ),
    (client) => Effect.promise(() => client.close()),
  );
const stored = query("SELECT id FROM t ORDER BY id", {});

serverTests("Async INSERT", (it) => {
  it.effect(
    "groups equal rows from concurrent calls, waits and keeps every row",
    () =>
      Effect.gen(function* () {
        const { url, seed } = yield* database;
        const admin = yield* connect(baseUrl());
        const client = yield* queue(url);
        yield* seed([
          "CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id SETTINGS non_replicated_deduplication_window=100",
        ]);
        const batch = insert("t", ["id"]);
        yield* Effect.gen(function* () {
          const db = yield* ClickHouse;
          yield* Effect.all(
            Array.from({ length: 5 }, () =>
              db.insert(batch, [{ id: 1n }], { asyncInsert: true }),
            ),
            { concurrency: "unbounded" },
          );
        }).pipe(Effect.provide(ClickHouse.layer(client)));
        yield* Effect.promise(async () => {
          expect(await stored.run(client, {})).toEqual(
            Array(5).fill({ id: 1n }),
          );
          await admin.command({
            query: "SYSTEM FLUSH LOGS asynchronous_insert_log",
          });
          const log = await admin.query({
            query: `SELECT toUInt32(count()) AS calls,
                toUInt32(uniqExact(flush_query_id)) AS flushes
              FROM system.asynchronous_insert_log
              WHERE event_date >= today() - 1 AND database = {db:String}`,
            query_params: { db: new URL(url).pathname.slice(1) },
            format: "JSONEachRow",
          });
          const [row] = await log.json<{ calls: number; flushes: number }>();
          expect(row?.calls).toBe(5);
          expect(row?.flushes).toBeLessThan(5);
        });
      }),
  );

  it.effect("fails every call in a flush that ClickHouse rejects", () =>
    Effect.gen(function* () {
      const { url, seed } = yield* database;
      const client = yield* queue(url);
      yield* seed([
        "CREATE TABLE t (id UInt64, CONSTRAINT small CHECK id < 10) ENGINE=MergeTree ORDER BY id",
      ]);
      const batch = insert("t", ["id"]);
      const send = (id: bigint) =>
        batch.insert(client, [{ id }], { asyncInsert: true });
      yield* Effect.promise(async () => {
        const results = await Promise.allSettled([send(1n), send(10n)]);
        expect(results).toEqual(
          Array(2).fill({
            status: "rejected",
            reason: expect.objectContaining({ _tag: "DatabaseRejected" }),
          }),
        );
        expect(await stored.run(client, {})).toEqual([]);
        await send(2n);
        expect(await stored.run(client, {})).toEqual([{ id: 2n }]);
      });
    }),
  );

  // Documented in docs/inserts.md, so notice if ClickHouse changes it.
  it.effect("drops an equal plain batch inside a deduplication window", () =>
    Effect.gen(function* () {
      const { client, seed } = yield* database;
      yield* seed([
        "CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id SETTINGS non_replicated_deduplication_window=100",
      ]);
      const batch = insert("t", ["id"]);
      yield* Effect.promise(async () => {
        await batch.insert(client, [{ id: 1n }]);
        await batch.insert(client, [{ id: 1n }]);
        expect(await stored.run(client, {})).toEqual([{ id: 1n }]);
      });
    }),
  );
});
