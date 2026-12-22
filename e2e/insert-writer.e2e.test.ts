import { type BatchFailed, insert, query } from "clickbox";
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { run } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { connect, database, serverTests } from "./server.ts";

const stored = query("SELECT id FROM t ORDER BY id", {});
const table =
  "CREATE TABLE t (id UInt64, CONSTRAINT small CHECK id < 1000) ENGINE=MergeTree ORDER BY id SETTINGS non_replicated_deduplication_window=100";
const batch = insert("t", ["id"]);
const rows = (...ids: number[]) => ids.map((id) => ({ id: BigInt(id) }));
const isBatch = /INSERT INTO `t`/;

serverTests("Insert writer", (it) => {
  it.effect(
    "stores many single rows in few parts and keeps equal batches",
    () =>
      Effect.gen(function* () {
        const { client, seed } = yield* database;
        yield* seed([table, "SYSTEM STOP MERGES t"]);
        yield* Effect.promise(async () => {
          await using writer = batch.writer(client, {
            maxRows: 100,
            maxWaitMs: 60_000,
            onBatchFailed: () => {},
          });
          const ids = Array.from({ length: 200 }, (_, i) => i);
          await Promise.all(rows(...ids).map((row) => writer.write(row)));
          expect(await stored.run(client, {})).toEqual(rows(...ids));
          const parts = query(
            "SELECT toUInt32(count()) AS n FROM system.parts WHERE database = currentDatabase() AND table = 't' AND active",
            {},
          );
          expect(await parts.run(client, {})).toEqual([{ n: 2 }]);

          await client.command({ query: "TRUNCATE TABLE t" });
          for (let i = 0; i < 2; i++) {
            await writer.add(rows(1));
            await writer.flush();
          }
          expect(await stored.run(client, {})).toEqual(rows(1, 1));
        });
      }),
  );

  it.effect(
    "fails every call in a batch that ClickHouse rejects, then carries on",
    () =>
      Effect.gen(function* () {
        const { client, seed } = yield* database;
        yield* seed([table]);
        yield* Effect.promise(async () => {
          const failures: BatchFailed[] = [];
          await using writer = batch.writer(client, {
            maxRows: 2,
            maxWaitMs: 60_000,
            onBatchFailed: (failure) => void failures.push(failure),
          });
          const results = await Promise.allSettled([
            writer.write(rows(1)),
            writer.write(rows(1000)),
          ]);
          expect(failures).toEqual([
            expect.objectContaining({
              outcome: "uncertain",
              rows: rows(1, 1000),
              cause: expect.objectContaining({ _tag: "DatabaseRejected" }),
            }),
          ]);
          expect(results).toEqual(
            Array(2).fill({ status: "rejected", reason: failures[0] }),
          );
          await writer.write(rows(2, 3));
          expect(await stored.run(client, {})).toEqual(rows(2, 3));
        });
      }),
  );

  it.effect("stores and reports rows from an Effect program", () =>
    Effect.gen(function* () {
      const { client, seed } = yield* database;
      yield* seed([table]);
      const failures: BatchFailed[] = [];
      yield* Effect.gen(function* () {
        const db = yield* ClickHouse;
        const writer = yield* db.writer(batch, {
          maxWaitMs: 60_000,
          onBatchFailed: (failure) =>
            Effect.sync(() => void failures.push(failure)),
        });
        yield* writer.add(rows(1000));
        const { failures: reported } = yield* Effect.flip(writer.flush);
        expect(reported).toEqual(failures);
        yield* writer.add(rows(1));
        yield* writer.add(rows(2, 3));
      }).pipe(Effect.scoped, Effect.provide(ClickHouse.layer(client)));
      expect(failures).toEqual([
        expect.objectContaining({
          outcome: "uncertain",
          rows: rows(1000),
          cause: expect.objectContaining({ _tag: "DatabaseRejected" }),
        }),
      ]);
      expect(yield* Effect.promise(() => stored.run(client, {}))).toEqual(
        rows(1, 2, 3),
      );
    }),
  );

  it.effect("reports a stored batch as uncertain when its answer is lost", () =>
    Effect.gen(function* () {
      const { client, seed, url } = yield* database;
      yield* seed([table]);
      const network = yield* proxy(url, {
        rules: [{ match: isBatch, fault: "loseResponse", once: true }],
      });
      const faulty = yield* connect(network.url);
      yield* Effect.promise(async () => {
        const failures: BatchFailed[] = [];
        const writer = batch.writer(faulty, {
          maxWaitMs: 60_000,
          onBatchFailed: (failure) => void failures.push(failure),
        });
        await writer.add(rows(1, 2));
        await expect(writer.flush()).rejects.toMatchObject({
          _tag: "FlushFailed",
          failures: [
            {
              outcome: "uncertain",
              rows: rows(1, 2),
              cause: { _tag: "TransportError" },
            },
          ],
        });
        await writer.add(rows(3));
        await writer.close();
        expect(failures).toHaveLength(1);
        // Sent once each. The first batch was stored despite the failure.
        expect(network.sent(isBatch)).toHaveLength(2);
        expect(await stored.run(client, {})).toEqual(rows(1, 2, 3));
      });
    }),
  );

  it.effect("close waits for a batch that is already on its way", () =>
    Effect.gen(function* () {
      const { client, seed, url } = yield* database;
      yield* seed([table]);
      const arrived = Promise.withResolvers<void>();
      const forward = Promise.withResolvers<void>();
      const network = yield* proxy(url, {
        rules: [
          {
            match: isBatch,
            once: true,
            fault: {
              holdRequest: () => {
                arrived.resolve();
                return forward.promise;
              },
            },
          },
        ],
      });
      const slow = yield* connect(network.url);
      yield* Effect.promise(async () => {
        const writer = batch.writer(slow, {
          maxRows: 1,
          maxConcurrentFlushes: 1,
          onBatchFailed: () => {},
        });
        await writer.add(rows(1));
        await arrived.promise;
        await writer.add(rows(2));
        let closed = false;
        const close = writer.close().then(() => (closed = true));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(closed).toBe(false);
        expect(await stored.run(client, {})).toEqual([]);
        forward.resolve();
        await close;
        expect(await stored.run(client, {})).toEqual(rows(1, 2));
      });
    }),
  );

  it.effect(
    "drains on a normal exit and in a signal handler, not on process.exit",
    () =>
      Effect.gen(function* () {
        const { client, seed, url } = yield* database;
        yield* seed([table]);
        for (const [id, ending] of [
          ["1", "return"],
          ["2", "signal"],
          ["3", "exit"],
        ] as const)
          yield* run(["node", "writer-exit.ts", id, ending], url);
        expect(yield* Effect.promise(() => stored.run(client, {}))).toEqual(
          rows(1, 2),
        );
      }),
  );
});
