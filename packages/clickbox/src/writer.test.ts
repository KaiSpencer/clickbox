import { AsyncLocalStorage } from "node:async_hooks";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import { ClickHouseError, type ClickHouseClient } from "@clickhouse/client";
import { type BatchFailed, insert, type WriterOptions } from "./index.ts";
import { encoder } from "./encode.ts";
import { decodeRows } from "./rows.ts";
import type { Value } from "./sql.ts";

type Row = Record<string, Value>;
type Request = {
  rows: Record<string, unknown>[];
  settings: Record<string, unknown>;
  queryId: string | undefined;
  signal: AbortSignal;
  done: PromiseWithResolvers<void>;
};

// Records each request. With `hold`, a request finishes when the test says so.
function fixture({ type = "UInt64", hold = false } = {}) {
  const requests: Request[] = [];
  const types = [type];
  const query = vi.fn(async () => ({
    json: async () => [{ name: "id", type: types.at(-1), default_type: "" }],
  }));
  const exec = vi.fn(
    async (call: {
      values: Readable;
      query_id?: string;
      abort_signal: AbortSignal;
      clickhouse_settings: Record<string, unknown>;
    }) => {
      const done = Promise.withResolvers<void>();
      const signal = call.abort_signal;
      signal.addEventListener("abort", () => done.reject(signal.reason));
      const rows = await Array.fromAsync(decodeRows(call.values));
      requests.push({
        rows,
        settings: call.clickhouse_settings,
        queryId: call.query_id,
        signal,
        done,
      });
      if (!hold) done.resolve();
      await done.promise;
      return { stream: Readable.from([]) };
    },
  );
  const client = { query, exec } as unknown as ClickHouseClient;
  const statement = insert("t", ["id"], {
    sourceHash: "0123456789abcdef",
  });
  const failures: BatchFailed<Row>[] = [];
  const open = (options: Partial<WriterOptions<Row>> = {}) =>
    statement.writer(client, {
      maxWaitMs: 60_000,
      onBatchFailed: (failure) => void failures.push(failure),
      ...options,
    });
  const sent = (count: number) =>
    vi.waitFor(() => expect(requests).toHaveLength(count));
  return {
    statement,
    client,
    query,
    exec,
    requests,
    types,
    failures,
    open,
    sent,
  };
}
const row = (id: number) => ({ id: BigInt(id) });
const ids = (request: { rows: readonly Record<string, unknown>[] }) =>
  request.rows.map((r) => Number(r.id));
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
const pending = Symbol("pending");
const state = (work: Promise<unknown>) =>
  Promise.race([work.then(() => "done"), sleep(20, pending)]);

afterEach(() => vi.restoreAllMocks());

test("sends one tagged batch when it reaches the row limit", async () => {
  const { open, requests, query } = fixture();
  const writer = open({ maxRows: 3 });
  await Promise.all([writer.write(row(1)), writer.write([row(2), row(3)])]);
  expect(requests.map(ids)).toEqual([[1, 2, 3]]);
  expect(requests[0]!.settings).toMatchObject({
    async_insert: 0,
    wait_end_of_query: 1,
    insert_deduplication_token: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  await writer.write([row(4), row(5), row(6)]);
  expect(query).toHaveBeenCalledTimes(1);
  for (const { queryId } of requests)
    expect(queryId).toMatch(/^clickbox-0123456789abcdef-[0-9a-f-]{36}$/);
  expect(requests[0]!.queryId).not.toBe(requests[1]!.queryId);
  expect(requests[1]!.settings.insert_deduplication_token).not.toBe(
    requests[0]!.settings.insert_deduplication_token,
  );
  await writer.close();
});

test("never splits one call, and starts a new batch when it does not fit", async () => {
  const { open, requests } = fixture();
  const writer = open({ maxRows: 3, maxConcurrentFlushes: 1 });
  await writer.add([row(1), row(2)]);
  await writer.add([row(3), row(4)]);
  await writer.add(Array.from({ length: 5 }, (_, i) => row(10 + i)));
  await writer.close();
  expect(requests.map(ids)).toEqual([
    [1, 2],
    [3, 4],
    [10, 11, 12, 13, 14],
  ]);
});

test("sends by encoded size and by age", async () => {
  const { open, requests, sent } = fixture();
  const bySize = open({ maxBytes: 16 });
  await bySize.add([row(1), row(2)]);
  await sent(1);
  const byAge = open({ maxWaitMs: 5 });
  await byAge.add(row(3));
  await sent(2);
  expect(requests.map(ids)).toEqual([[1, 2], [3]]);
  await Promise.all([bySize.close(), byAge.close()]);
  expect(requests).toHaveLength(2);
});

test("a bad row rejects only its own call", async () => {
  const { open, requests, failures } = fixture();
  const writer = open();
  await writer.add(row(1));
  await expect(writer.add([row(2), { id: -1n }])).rejects.toMatchObject({
    _tag: "InvalidParameter",
    message: "Expected UInt64 for rows[1].id",
  });
  await writer.add(row(3));
  await writer.add([]);
  await writer.write([]);
  await writer.close();
  expect(requests.map(ids)).toEqual([[1, 3]]);
  expect(failures).toEqual([]);
});

test("reports a failed batch once to everyone, never resends it and carries on", async () => {
  const { open, requests, failures, sent } = fixture({ hold: true });
  const writer = open({ maxRows: 2 });
  await writer.add(row(1));
  const write = writer.write(row(2));
  await sent(1);
  const flush = writer.flush();
  requests[0]!.done.reject(new ClickHouseError({ message: "no", code: "1" }));
  const failure = await write.catch((error) => error);
  expect(failure).toMatchObject({
    _tag: "BatchFailed",
    outcome: "uncertain",
    rows: [row(1), row(2)],
    token: requests[0]!.settings.insert_deduplication_token,
    cause: { _tag: "DatabaseRejected" },
  });
  await expect(flush).rejects.toMatchObject({
    _tag: "FlushFailed",
    failures: [failure],
  });
  expect(failures).toEqual([failure]);

  const next = writer.write([row(3), row(4)]);
  await sent(2);
  requests[1]!.done.resolve();
  await next;
  await writer.close();
  expect(requests.map(ids)).toEqual([
    [1, 2],
    [3, 4],
  ]);
});

test.for([
  [
    "throws",
    () => {
      throw Error("callback bug");
    },
  ],
  [
    "rejects",
    async () => {
      throw Error("callback bug");
    },
  ],
] as const)(
  "keeps reporting and writing when onBatchFailed %s",
  async ([, onBatchFailed]) => {
    const warn = vi.spyOn(process, "emitWarning").mockReturnValue();
    const { open, exec, requests } = fixture();
    const writer = open({ onBatchFailed });
    for (const wait of ["flush", "close"] as const) {
      exec.mockRejectedValueOnce(Error("lost acknowledgement"));
      const write = writer.write(row(1));
      const waited = writer[wait]();
      await expect(write).rejects.toMatchObject({ _tag: "BatchFailed" });
      await expect(waited).rejects.toMatchObject({
        failures: [{ outcome: "uncertain", rows: [row(1)] }],
      });
      if (wait === "flush") {
        await writer.add(row(2));
        await writer.flush();
      }
    }
    expect(requests.map(ids)).toEqual([[2]]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]).toEqual([
      expect.stringContaining("batch of 1 rows"),
      expect.objectContaining({
        detail: expect.stringContaining("callback bug"),
      }),
    ]);
  },
);

test("survives a callback that throws something unprintable", async () => {
  const warn = vi.spyOn(process, "emitWarning").mockReturnValue();
  const { open, exec } = fixture();
  exec.mockRejectedValueOnce(Error("lost acknowledgement"));
  const writer = open({
    onBatchFailed: () => {
      throw {
        [inspect.custom]() {
          throw Error("not printable");
        },
      };
    },
  });
  await writer.add(row(1));
  await expect(writer.close()).rejects.toMatchObject({ _tag: "FlushFailed" });
  expect(warn).toHaveBeenCalledTimes(1);
});

test("reports the rows as accepted after the caller changes them", async () => {
  const type =
    "Tuple(a Array(Nullable(String)), b Map(UInt64, Decimal(9, 2)), c DateTime64(3), d UUID, e Float64, f Bool, g LowCardinality(String), h Int8, i Date32, j DateTime)";
  const { open, exec, failures } = fixture({ type });
  const writer = open();
  const value = {
    a: ["🪿", null, ""],
    b: [
      [1n, "-1.25"],
      [1n, "2.50"],
    ],
    c: "1969-12-31T23:59:59.123Z",
    d: "00112233-4455-6677-8899-aabbccddeeff",
    e: -0.5,
    f: true,
    g: "x",
    h: -128,
    i: "1901-02-03",
    j: "2026-12-22T00:00:00Z",
  };
  const accepted = structuredClone(value);
  const mutable = { id: value as unknown as Value };
  await writer.add(mutable);
  value.a[0] = "changed";
  mutable.id = null;
  exec.mockRejectedValueOnce(Error("lost acknowledgement"));
  await expect(writer.flush()).rejects.toMatchObject({ _tag: "FlushFailed" });
  expect(failures[0]!.rows).toEqual([{ id: accepted }]);
  await writer.close();
});

test("holds back callers once the buffer is full, in order", async () => {
  const { open, requests, sent } = fixture({ hold: true });
  // Room for four encoded UInt64 rows.
  const writer = open({ maxBufferedBytes: 32, maxConcurrentFlushes: 1 });
  let accepted = 0;
  const producer = (async () => {
    for (let i = 0; i < 12; i++) {
      await writer.add(row(i));
      accepted++;
    }
  })();
  await sent(1);
  await sleep(20);
  expect(accepted).toBe(4);
  requests[0]!.done.resolve();
  await sent(2);
  await sleep(20);
  expect(accepted).toBe(8);
  requests[1]!.done.resolve();
  await producer;
  const close = writer.close();
  await sent(3);
  requests[2]!.done.resolve();
  await close;
  expect(requests.flatMap(ids)).toEqual(
    Array.from({ length: 12 }, (_, i) => i),
  );
});

test("an aborted call leaves the queue and lets a smaller one in", async () => {
  const { open, requests, sent } = fixture({ hold: true });
  const writer = open({ maxBufferedBytes: 32 });
  await writer.add([row(1), row(2), row(3)]);
  const controller = new AbortController();
  const large = writer.add([row(4), row(5)], controller.signal);
  const small = writer.add(row(6));
  expect(await state(small)).toBe(pending);
  controller.abort();
  await expect(large).rejects.toMatchObject({ name: "AbortError" });
  await small;
  const close = writer.close();
  await sent(2);
  for (const { done } of requests) done.resolve();
  await close;
  expect(requests.map(ids)).toEqual([[1, 2, 3], [6]]);
});

test("sends none of several queued calls that share an aborted signal", async () => {
  const { open, requests, sent } = fixture({ hold: true });
  const writer = open({ maxBufferedBytes: 32 });
  await writer.add([row(1), row(2), row(3)]);
  const controller = new AbortController();
  const calls = [
    writer.write([row(4), row(5)], controller.signal),
    writer.add(row(6), controller.signal),
  ];
  const results = Promise.allSettled(calls);
  await sent(1);
  controller.abort();
  expect((await results).map((r) => r.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  requests[0]!.done.resolve();
  await writer.close();
  expect(requests.map(ids)).toEqual([[1, 2, 3]]);
});

test("a slow onBatchFailed keeps its batch in the buffer", async () => {
  const { statement, client, exec, requests } = fixture();
  exec.mockRejectedValue(Error("outage"));
  const saved = Promise.withResolvers<void>();
  const onBatchFailed = vi.fn(() => saved.promise);
  const writer = statement.writer(client, {
    maxRows: 1,
    maxBufferedBytes: 16,
    onBatchFailed,
  });
  const producer = (async () => {
    for (let i = 0; i < 10; i++) await writer.write(row(i)).catch(() => {});
  })();
  await sleep(30);
  expect(onBatchFailed).toHaveBeenCalledTimes(2);
  saved.resolve();
  await producer;
  expect(onBatchFailed).toHaveBeenCalledTimes(10);
  await writer.close();
  expect(requests).toEqual([]);
});

test("limits how many batches are sent at once", async () => {
  const { open, requests, sent } = fixture({ hold: true });
  const writer = open({ maxRows: 1 });
  for (let i = 0; i < 4; i++) await writer.add(row(i));
  await sent(2);
  await sleep(20);
  expect(requests).toHaveLength(2);
  requests[1]!.done.resolve();
  await sent(3);
  requests[0]!.done.resolve();
  requests[2]!.done.resolve();
  await sent(4);
  requests[3]!.done.resolve();
  await writer.close();
});

test("flush and close include calls that nobody awaited yet", async () => {
  const { open, requests } = fixture();
  const writer = open();
  const first = writer.add(row(1));
  await writer.flush();
  expect(requests.map(ids)).toEqual([[1]]);
  const second = writer.add(row(2));
  await writer.close();
  expect(requests.map(ids)).toEqual([[1], [2]]);
  await Promise.all([first, second]);
  await expect(writer.add(row(3))).rejects.toMatchObject({
    _tag: "WriterClosed",
  });
  await writer.close();
});

test("close waits for a running batch, queued calls and onBatchFailed", async () => {
  const saved = Promise.withResolvers<void>();
  const { open, requests, sent } = fixture({ hold: true });
  const writer = open({
    maxRows: 1,
    maxBufferedBytes: 8,
    onBatchFailed: () => saved.promise,
  });
  await writer.add(row(1));
  const queued = writer.write(row(2));
  await sent(1);
  const close = writer.close();
  expect(await state(close)).toBe(pending);
  requests[0]!.done.resolve();
  await sent(2);
  requests[1]!.done.reject(Error("lost acknowledgement"));
  await expect(queued).rejects.toMatchObject({ _tag: "BatchFailed" });
  const settled = close.catch((error) => error);
  expect(await state(settled)).toBe(pending);
  saved.resolve();
  expect(await settled).toMatchObject({ failures: [{ rows: [row(2)] }] });
});

test("aborting close cancels running batches and gives back unsent rows", async () => {
  const { statement, client, requests, sent } = fixture({ hold: true });
  const failures: BatchFailed<Row>[] = [];
  const writer = statement.writer(client, {
    maxWaitMs: 60_000,
    maxRows: 2,
    maxBufferedBytes: 40,
    maxConcurrentFlushes: 1,
    // A callback that never finishes must not outlast the deadline.
    onBatchFailed: (failure) => {
      failures.push(failure);
      return new Promise<void>(() => {});
    },
  });
  await writer.add([row(1), row(2)]);
  await writer.add([row(3), row(4)]);
  const unsent = writer.write(row(5));
  const queued = writer.add([row(6), row(7)]);
  await sent(1);
  const controller = new AbortController();
  const close = writer.close(controller.signal);
  expect(await state(close)).toBe(pending);
  controller.abort(Error("deadline"));
  await expect(queued).rejects.toThrow("deadline");
  await expect(unsent).rejects.toMatchObject({ outcome: "not-sent" });
  const error = await close.catch((e) => e);
  expect(error._tag).toBe("FlushFailed");
  expect(requests[0]!.signal.aborted).toBe(true);
  expect(requests).toHaveLength(1);
  expect(failures).toHaveLength(3);
  expect(error.failures).toEqual(expect.arrayContaining(failures));
  expect(
    failures
      .map((f) => [f.outcome, ids(f), typeof f.token])
      .sort(
        (a, b) => Number((a[1] as number[])[0]) - Number((b[1] as number[])[0]),
      ),
  ).toEqual([
    ["uncertain", [1, 2], "string"],
    ["not-sent", [3, 4], "undefined"],
    ["not-sent", [5], "undefined"],
  ]);
});

test("aborting close stops waiting for a stuck callback", async () => {
  const { open, exec } = fixture();
  exec.mockRejectedValueOnce(Error("outage"));
  const onBatchFailed = vi.fn(() => new Promise<void>(() => {}));
  const writer = open({ maxRows: 1, onBatchFailed });
  await writer.add(row(1));
  await vi.waitFor(() => expect(onBatchFailed).toHaveBeenCalled());
  const controller = new AbortController();
  const close = writer.close(controller.signal);
  expect(await state(close)).toBe(pending);
  controller.abort();
  await expect(close).rejects.toMatchObject({
    failures: [{ outcome: "uncertain", rows: [row(1)] }],
  });
});

test("closing with an aborted signal sends nothing", async () => {
  const { open, exec, failures } = fixture();
  const writer = open();
  await writer.add(row(1));
  await expect(writer.close(AbortSignal.abort())).rejects.toMatchObject({
    _tag: "FlushFailed",
    failures: [{ outcome: "not-sent", rows: [row(1)] }],
  });
  expect(exec).not.toHaveBeenCalled();
  expect(failures).toHaveLength(1);
});

test("aborting close cancels a response that never ends", async () => {
  const { open, exec } = fixture();
  const stream = new Readable({ read() {} });
  exec.mockResolvedValueOnce({ stream });
  const writer = open({ maxRows: 1 });
  await writer.add(row(1));
  const controller = new AbortController();
  const close = writer.close(controller.signal);
  expect(await state(close)).toBe(pending);
  controller.abort(Error("deadline"));
  await expect(close).rejects.toMatchObject({
    failures: [{ outcome: "uncertain", cause: { message: "deadline" } }],
  });
  expect(stream.destroyed).toBe(true);
});

test("aborting flush early still sends the rows it covers", async () => {
  const { open, requests, sent } = fixture();
  const writer = open();
  const controller = new AbortController();
  const add = writer.add(row(1));
  const flush = writer.flush(controller.signal);
  controller.abort();
  await expect(flush).rejects.toMatchObject({ name: "AbortError" });
  await add;
  await sent(1);
  expect(requests.map(ids)).toEqual([[1]]);
  await writer.close();
});

test("aborting write or flush stops the wait, not the batch", async () => {
  const { open, requests, failures, sent } = fixture({ hold: true });
  const writer = open({ maxRows: 1 });
  const controller = new AbortController();
  const write = writer.write(row(1), controller.signal);
  await sent(1);
  const flush = writer.flush(controller.signal);
  controller.abort();
  await expect(write).rejects.toMatchObject({ name: "AbortError" });
  await expect(flush).rejects.toMatchObject({ name: "AbortError" });
  expect(requests[0]!.signal.aborted).toBe(false);
  requests[0]!.done.resolve();
  await writer.close();
  expect(failures).toEqual([]);
});

test("disposal closes the writer without repeating a reported failure", async () => {
  const { open, exec, requests } = fixture();
  {
    await using writer = open();
    await writer.add(row(1));
  }
  expect(requests.map(ids)).toEqual([[1]]);
  exec.mockRejectedValueOnce(Error("lost acknowledgement"));
  {
    await using writer = open();
    await writer.add(row(2));
    await expect(writer.close()).rejects.toMatchObject({ _tag: "FlushFailed" });
  }
  exec.mockRejectedValueOnce(Error("lost acknowledgement"));
  await expect(
    (async () => {
      await using writer = open();
      await writer.add(row(3));
    })(),
  ).rejects.toMatchObject({ _tag: "FlushFailed" });
});

test("starts a new batch when the table was described again", async () => {
  const { statement, client, open, requests, types } = fixture();
  const writer = open();
  await writer.add(row(1));
  types.push("String");
  statement.invalidate(client);
  await writer.add({ id: "new" });
  await writer.close();
  expect(requests.map((r) => r.rows)).toEqual([[{ id: 1n }], [{ id: "new" }]]);
});

test("a failed table lookup rejects the call and leaves the writer usable", async () => {
  const { open, query, requests } = fixture();
  const writer = open();
  query.mockRejectedValueOnce(Error("disconnect"));
  await expect(writer.add(row(1))).rejects.toMatchObject({
    _tag: "TransportError",
  });
  await writer.add(row(2));
  await writer.close();
  expect(requests.map(ids)).toEqual([[2]]);
});

test("buffers single rows at their encoded size", async () => {
  const { open } = fixture();
  const writer = open({ maxRows: 1_000_000 });
  await writer.add(row(0));
  collect();
  const before = process.memoryUsage().arrayBuffers;
  for (let i = 0; i < 2_000; i++) await writer.add(row(i));
  // At one 64 KiB buffer per call this would hold 128 MB. V8 can free buffers
  // shortly after a collection, so allow it a few attempts.
  await vi.waitFor(() => {
    collect();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(5e6);
  });
  await writer.close();
});

test("calls waiting for space hold only their encoded rows", async () => {
  const { open, requests, sent } = fixture({ hold: true });
  const writer = open({ maxBufferedBytes: 8 });
  await writer.add(row(0));
  collect();
  const before = process.memoryUsage().arrayBuffers;
  const adds = Array.from({ length: 500 }, (_, i) => writer.add(row(i)));
  await sent(1);
  // At one 64 KiB buffer per call this would hold 32 MB.
  await vi.waitFor(() => {
    collect();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(5e6);
  });
  const close = writer.close(AbortSignal.abort()).catch(() => {});
  await Promise.allSettled([...adds, close]);
  expect(requests).toHaveLength(1);
});

test("encoding a small row does not keep the driver's large buffer", async () => {
  const { encode } = encoder({ id: "UInt64" });
  const chunks = await Promise.all(
    Array.from({ length: 100 }, (_, i) => encode([row(i)])),
  );
  // Node packs small copies into shared buffers.
  expect(new Set(chunks.flat().map((c) => c.buffer)).size).toBeLessThan(5);
  const large = { id: "x".repeat(50_000) };
  const kept = await encoder({ id: "String" }).encode([large, large]);
  expect(kept.map((c) => c.length)).toEqual([50_003, 50_003]);
});

test("batches run in the context that created the writer", async () => {
  const { open, exec } = fixture();
  const storage = new AsyncLocalStorage<string>();
  const seen: string[] = [];
  const outage = async () => {
    seen.push("send " + storage.getStore());
    throw Error("outage");
  };
  const options = {
    maxConcurrentFlushes: 1,
    onBatchFailed: () => void seen.push("report " + storage.getStore()),
  };
  const create = (extra: Partial<WriterOptions<Row>>) =>
    storage.run("owner", () => open({ ...options, ...extra }));

  // Sent by a full batch, the second one when the first finishes.
  exec.mockImplementation(outage as never);
  const full = create({ maxRows: 1 });
  await Promise.allSettled(
    ["a", "b"].map((name, i) => storage.run(name, () => full.write(row(i)))),
  );
  await storage.run("c", () => full.close());
  // Sent by the timer.
  const timed = create({ maxWaitMs: 1 });
  await storage.run("a", () => timed.write(row(1)).catch(() => {}));
  await storage.run("c", () => timed.close());
  // Sent by a flush.
  const flushed = create({});
  await storage.run("a", () => flushed.add(row(1)));
  await storage.run("b", () => flushed.flush().catch(() => {}));
  // Given up by close.
  await storage.run("a", () => flushed.add(row(2)));
  await storage.run("b", () =>
    flushed.close(AbortSignal.abort()).catch(() => {}),
  );
  expect(seen.filter((entry) => !entry.endsWith(" owner"))).toEqual([]);
  expect(seen).toHaveLength(9);
});

test("a stuck callback does not keep the caller that aborted close", async () => {
  const { open } = fixture();
  const stuck = Promise.withResolvers<void>();
  const writer = open({ onBatchFailed: () => stuck.promise });
  await writer.add(row(1));
  const storage = new AsyncLocalStorage<object>();
  let context: WeakRef<object> | undefined;
  await (async () => {
    const store = {};
    context = new WeakRef(store);
    await storage.run(store, () =>
      writer.close(AbortSignal.abort()).catch(() => {}),
    );
  })();
  // The engine may still hold the latest context, so replace it.
  await storage.run({}, () => sleep(1));
  await vi.waitFor(() => {
    collect();
    expect(context!.deref()).toBeUndefined();
  });
  stuck.resolve();
});

test("a finished flush keeps nothing from its caller", async () => {
  const { open } = fixture();
  const writer = open();
  const storage = new AsyncLocalStorage<object>();
  const contexts: WeakRef<object>[] = [];
  for (let i = 0; i < 20; i++) {
    const context = {};
    contexts.push(new WeakRef(context));
    await storage.run(context, () => writer.flush());
  }
  // The engine may still hold the latest one.
  await vi.waitFor(() => {
    collect();
    expect(contexts.filter((c) => c.deref()).length).toBeLessThanOrEqual(1);
  });
  await writer.close();
});

test("an abandoned flush keeps no failures while a callback is stuck", async () => {
  const { statement, client, exec } = fixture();
  exec.mockRejectedValue(Error("outage"));
  const stuck = Promise.withResolvers<void>();
  const failures: WeakRef<object>[] = [];
  const writer = statement.writer(client, {
    maxRows: 1,
    maxBufferedBytes: 16,
    onBatchFailed: (failure) => {
      failures.push(new WeakRef(failure));
      return failures.length === 1 ? stuck.promise : undefined;
    },
  });
  const storage = new AsyncLocalStorage<object>();
  const contexts: WeakRef<object>[] = [];
  await writer.add(row(0));
  for (let i = 1; i <= 20; i++) {
    const context = {};
    contexts.push(new WeakRef(context));
    await storage.run(context, async () => {
      const controller = new AbortController();
      await writer.add(row(i));
      const flush = writer.flush(controller.signal);
      await vi.waitFor(() => expect(failures).toHaveLength(i + 1));
      controller.abort();
      await flush.catch(() => {});
    });
  }
  await vi.waitFor(() => {
    collect();
    // The stuck batch and whatever the engine still holds from the last turn.
    expect(failures.filter((f) => f.deref()).length).toBeLessThanOrEqual(2);
    expect(contexts.filter((c) => c.deref()).length).toBeLessThanOrEqual(1);
  });
  stuck.resolve();
  await writer.close().catch(() => {});
});

test("an aborted write keeps nothing from its caller", async () => {
  const { open, sent, requests } = fixture({ hold: true });
  const writer = open();
  const storage = new AsyncLocalStorage<object>();
  const contexts: WeakRef<object>[] = [];
  for (let i = 0; i < 20; i++) {
    const context = {};
    contexts.push(new WeakRef(context));
    await storage.run(context, async () => {
      const controller = new AbortController();
      const write = writer.write(row(i), controller.signal);
      // Let it join the batch first.
      await sleep(1);
      controller.abort();
      await write.catch(() => {});
    });
  }
  await vi.waitFor(() => {
    collect();
    expect(contexts.filter((c) => c.deref()).length).toBeLessThanOrEqual(1);
  });
  const close = writer.close();
  await sent(1);
  expect(ids(requests[0]!)).toHaveLength(20);
  requests[0]!.done.resolve();
  await close;
});

test("rejects a skipped call even if it never hears about the abort", async () => {
  const { open, requests, sent } = fixture({ hold: true });
  const writer = open({ maxBufferedBytes: 8 });
  await writer.add(row(1));
  const controller = new AbortController();
  controller.signal.addEventListener("abort", (event) =>
    event.stopImmediatePropagation(),
  );
  const add = writer.add(row(2), controller.signal);
  await sent(1);
  controller.abort(Error("gone"));
  requests[0]!.done.resolve();
  await expect(add).rejects.toThrow("gone");
  await writer.close();
  expect(requests.map(ids)).toEqual([[1]]);
});

test("calls made while the writer runs outside code are not lost", async () => {
  const { open, exec, requests } = fixture();
  const first = open();
  await first.add(row(0));
  await first.flush();
  let close: Promise<void> | undefined;
  await first.add({
    get id() {
      close ??= first.close();
      return 1n;
    },
  });
  await close;
  expect(requests.map(ids)).toEqual([[0], [1]]);

  const second = open();
  await second.add(row(2));
  let late: Promise<void> | undefined;
  const send = exec.getMockImplementation()!;
  exec.mockImplementationOnce((call) => {
    late = second.add(row(3));
    late.catch(() => {});
    return send(call);
  });
  await second.close();
  await expect(late).rejects.toMatchObject({ _tag: "WriterClosed" });
  expect(requests.map(ids)).toEqual([[0], [1], [2]]);
});

test("a client that aborts close while the writer works sends nothing more", async () => {
  const { open, exec, requests } = fixture();
  const send = exec.getMockImplementation()!;
  // Closing from inside the request that a later call set off.
  const first = open({ maxRows: 2, maxConcurrentFlushes: 1 });
  let close: Promise<unknown> | undefined;
  exec.mockImplementationOnce((call) => {
    close = first.close(AbortSignal.abort()).catch((error) => error);
    return send(call);
  });
  await first.add(row(1));
  await first.add([row(2), row(3)]).catch(() => {});
  await vi.waitFor(() => expect(close).toBeDefined());
  expect(await close).toMatchObject({
    failures: expect.arrayContaining([
      expect.objectContaining({ outcome: "uncertain", rows: [row(1)] }),
      expect.objectContaining({ outcome: "not-sent", rows: [row(2), row(3)] }),
    ]),
  });
  expect(requests.length).toBeLessThanOrEqual(1);

  // Aborting the signal of the close() that sends the batch.
  const second = open();
  await second.add(row(4));
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  exec.mockImplementationOnce(({ abort_signal }) => {
    controller.abort(Error("deadline"));
    signal = abort_signal;
    return Promise.reject(Error("aborted"));
  });
  await expect(second.close(controller.signal)).rejects.toMatchObject({
    failures: [{ outcome: "uncertain" }],
  });
  expect(signal?.aborted).toBe(true);
});

test("a queued call whose batch was sent does not reject", async () => {
  const { open, exec, requests, sent } = fixture({ hold: true });
  const writer = open({ maxRows: 1, maxBufferedBytes: 8 });
  await writer.add(row(1));
  await sent(1);
  const send = exec.getMockImplementation()!;
  const controller = new AbortController();
  exec.mockImplementationOnce((call) => {
    controller.abort();
    return send(call);
  });
  const queued = writer.add(row(2), controller.signal);
  requests[0]!.done.resolve();
  await queued;
  await sent(2);
  requests[1]!.done.resolve();
  await writer.close();
});

test("a client that closes the writer during a table lookup stops it", async () => {
  const { open, query, exec } = fixture();
  const writer = open();
  let close: Promise<void> | undefined;
  let signal: AbortSignal | undefined;
  query.mockImplementationOnce(((call: { abort_signal: AbortSignal }) => {
    signal = call.abort_signal;
    close = writer.close(AbortSignal.abort(Error("deadline")));
    return new Promise(() => {});
  }) as never);
  await expect(writer.add(row(1))).rejects.toThrow("deadline");
  await close;
  expect(signal?.aborted).toBe(true);
  expect(exec).not.toHaveBeenCalled();
});

test("a stalled table lookup keeps nothing from callers that gave up", async () => {
  const { open, query } = fixture();
  const lookup = Promise.withResolvers<never>();
  query.mockReturnValueOnce(lookup.promise);
  const writer = open();
  const patient = writer.add(row(0)).catch((error) => error);
  const storage = new AsyncLocalStorage<object>();
  const contexts: WeakRef<object>[] = [];
  for (let i = 1; i <= 20; i++) {
    const context = {};
    contexts.push(new WeakRef(context));
    await storage.run(context, async () => {
      const controller = new AbortController();
      const add = writer.add(row(i), controller.signal);
      const flush = writer.flush(controller.signal);
      controller.abort();
      await Promise.allSettled([add, flush]);
    });
  }
  await vi.waitFor(() => {
    collect();
    expect(contexts.filter((c) => c.deref()).length).toBeLessThanOrEqual(1);
  });
  lookup.reject(Error("disconnect"));
  expect(await patient).toMatchObject({ _tag: "TransportError" });
  await writer.close();
});

test("a flush does not wait for calls made after it", async () => {
  const { statement, client, open, query, requests, sent } = fixture();
  const writer = open();
  await writer.add(row(0));
  await writer.flush();
  const first = writer.add(row(1));
  const flushed = writer.flush();
  statement.invalidate(client);
  const lookup = Promise.withResolvers<never>();
  query.mockReturnValueOnce(lookup.promise);
  const second = writer.add(row(2)).catch(() => {});
  const later = writer.flush();
  await first;
  await flushed;
  await sent(2);
  expect(requests.map(ids)).toEqual([[0], [1]]);
  lookup.reject(Error("disconnect"));
  await Promise.all([second, later]);
  await writer.close();
});

test("stops encoding a call as soon as it is too large", async () => {
  const { open, exec } = fixture({ type: "String" });
  const writer = open({ maxBufferedBytes: 100_000 });
  const id = "x".repeat(50_000);
  let read = 0;
  const large = Array.from({ length: 1_000 }, () => ({
    get id() {
      read++;
      return id;
    },
  }));
  await expect(writer.add(large)).rejects.toMatchObject({
    _tag: "InvalidParameter",
    message: "These rows take more than maxBufferedBytes (100000)",
  });
  expect(read).toBeLessThan(10);
  await writer.close();
  expect(exec).not.toHaveBeenCalled();
});

test("stops growing the buffer for one row that is too large", async () => {
  vi.spyOn(console, "warn").mockReturnValue();
  const { open } = fixture({ type: "String" });
  const writer = open({ maxBufferedBytes: 100_000 });
  const allocate = vi.spyOn(Buffer, "allocUnsafe");
  await expect(
    writer.add({ id: "x".repeat(8 * 1024 * 1024) }),
  ).rejects.toMatchObject({ _tag: "InvalidParameter" });
  expect(Math.max(...allocate.mock.calls.map(([size]) => size))).toBe(
    256 * 1024,
  );
  await writer.add({ id: "x".repeat(99_000) });
  await writer.close();
});

test("aborting close stops a call that is still encoding", async () => {
  const { open, exec } = fixture({ type: "String" });
  const writer = open();
  await writer.add({ id: "first" });
  const id = "x".repeat(50_000);
  const rows: Row[] = Array.from({ length: 48 }, () => ({ id }));
  const add = writer.add([...rows, { id: null }]);
  const close = writer.close(AbortSignal.abort(Error("deadline")));
  await expect(add).rejects.toThrow("deadline");
  await expect(close).rejects.toMatchObject({
    failures: [{ outcome: "not-sent" }],
  });
  expect(exec).not.toHaveBeenCalled();
});

test("reads no rows once close is aborted during the table lookup", async () => {
  // Abort at every step between the lookup's answer and the first row.
  for (let steps = 0; steps < 30; steps++) {
    const { open, query } = fixture();
    const lookup = Promise.withResolvers<void>();
    const result = {
      close() {},
      json: async () => {
        await lookup.promise;
        return [{ name: "id", type: "UInt64", default_type: "" }];
      },
    };
    query.mockResolvedValueOnce(result);
    const writer = open();
    let aborted = false;
    let late = false;
    const add = writer
      .add({
        get id() {
          late ||= aborted;
          return 1n;
        },
      })
      .catch(() => {});
    await vi.waitFor(() => expect(query).toHaveBeenCalled());
    lookup.resolve();
    for (let step = 0; step < steps; step++) await Promise.resolve();
    aborted = true;
    await writer.close(AbortSignal.abort()).catch(() => {});
    await add;
    expect(late).toBe(false);
  }
});

test("aborting close leaves other flushes waiting for their callback", async () => {
  const { open, exec } = fixture();
  exec.mockRejectedValueOnce(Error("outage"));
  const saved = Promise.withResolvers<void>();
  const writer = open({ onBatchFailed: () => saved.promise });
  await writer.add(row(1));
  const flush = writer.flush().catch((error) => error);
  await vi.waitFor(() => expect(exec).toHaveBeenCalled());
  await expect(writer.close(AbortSignal.timeout(5))).rejects.toMatchObject({
    _tag: "FlushFailed",
  });
  expect(await state(flush)).toBe(pending);
  saved.resolve();
  expect(await flush).toMatchObject({ failures: [{ rows: [row(1)] }] });
});

test("a burst of callers that each add and flush stays fast", async () => {
  const { open, requests } = fixture();
  const writer = open();
  await Promise.all(
    Array.from({ length: 5_000 }, (_, i) => [
      writer.add(row(i)),
      writer.flush(),
    ]).flat(),
  );
  expect(requests.flatMap(ids)).toHaveLength(5_000);
  expect(requests.length).toBeLessThan(100);
  await writer.close();
  // Work that grew with the cube of the callers took minutes here. The limit is
  // generous, so that a busy machine does not fail the test.
}, 30_000);

test("aborting close does not depend on the client noticing", async () => {
  const { open, exec } = fixture();
  exec.mockReturnValueOnce(new Promise(() => {}));
  const writer = open({ maxRows: 1 });
  await writer.add(row(1));
  await vi.waitFor(() => expect(exec).toHaveBeenCalled());
  await expect(writer.close(AbortSignal.timeout(5))).rejects.toMatchObject({
    failures: [{ outcome: "uncertain", rows: [row(1)] }],
  });
});

test("an aborted signal stops only the wait for flush", async () => {
  const { open, requests, sent } = fixture();
  const writer = open();
  await writer.add(row(1));
  await expect(writer.flush(AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
  await sent(1);
  expect(requests.map(ids)).toEqual([[1]]);
  await writer.close();
});

test("a flush sends calls that start together as one batch", async () => {
  const { open, requests } = fixture();
  const writer = open();
  const calls = [1, 2, 3].map((id) => writer.add(row(id)));
  await writer.flush();
  await Promise.all(calls);
  expect(requests.map(ids)).toEqual([[1, 2, 3]]);
  await writer.close();
});

test("aborting close ends a table lookup whose body never arrives", async () => {
  const { open, query, exec } = fixture();
  const body = Promise.withResolvers<never>();
  const closeResult = vi.fn(() => body.reject(Error("closed")));
  query.mockResolvedValueOnce({
    json: () => body.promise,
    close: closeResult,
  } as never);
  const writer = open();
  const add = writer.add(row(1));
  const rejected = expect(add).rejects.toThrow("deadline");
  await sleep(5);
  const controller = new AbortController();
  const close = writer.close(controller.signal);
  controller.abort(Error("deadline"));
  await rejected;
  await close;
  expect(closeResult).toHaveBeenCalledTimes(1);
  expect(exec).not.toHaveBeenCalled();
});

test("rejects unusable options and calls that can never fit", async () => {
  const { statement, client, open, exec } = fixture();
  expect(() =>
    statement.writer(client, {} as unknown as WriterOptions<Row>),
  ).toThrow("Expected an onBatchFailed function");
  for (const options of [
    { maxRows: 0 },
    { maxRows: 1_000_001 },
    { maxBytes: 1.5 },
    { maxWaitMs: Infinity },
    { maxBufferedBytes: NaN },
    { maxConcurrentFlushes: -1 },
  ])
    expect(() => open(options)).toThrow(Object.keys(options)[0]);
  const writer = open({ maxBufferedBytes: 8 });
  await expect(writer.add([row(1), row(2)])).rejects.toMatchObject({
    _tag: "InvalidParameter",
    message: "These rows take more than maxBufferedBytes (8)",
  });
  await writer.close();
  expect(exec).not.toHaveBeenCalled();
});
