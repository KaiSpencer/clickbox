import { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import { ClickHouseError, type ClickHouseClient } from "@clickhouse/client";
import { insert } from "./index.ts";
import type { Value } from "./sql.ts";

function fixture(type = "UInt64") {
  const query = vi.fn(async () => ({
    json: async () => [{ name: "id", type, default_type: "" }],
  }));
  const bodies: Buffer[] = [];
  const exec = vi.fn(async ({ values }: { values: Readable }) => {
    bodies.push(Buffer.concat(await Array.fromAsync(values)));
    return { stream: Readable.from([]) };
  });
  const client = { query, exec } as unknown as ClickHouseClient;
  return { client, query, exec, bodies };
}
test("prepares once per client and statement and writes separate binary bodies", async () => {
  const batch = insert("t", ["id"]);
  const a = fixture(),
    b = fixture("String");
  await batch.insert(a.client, []);
  expect(a.query).not.toHaveBeenCalled();
  const rows = [{ id: 2n ** 64n - 1n }];
  await Promise.all([
    batch.insert(a.client, rows),
    batch.insert(a.client, rows),
  ]);
  await batch.insert(a.client, rows);
  expect(a.query).toHaveBeenCalledTimes(1);
  expect(a.exec).toHaveBeenCalledTimes(3);
  expect(a.exec).toHaveBeenCalledWith(
    expect.objectContaining({
      query: batch.sql,
      clickhouse_settings: expect.objectContaining({
        input_format_with_types_use_header: 1,
        async_insert: 0,
      }),
    }),
  );
  expect(a.bodies[0]).toEqual(
    Buffer.concat([Buffer.from("\x01\x02id\x06UInt64"), Buffer.alloc(8, 255)]),
  );
  await batch.insert(b.client, [{ id: "hello" }]);
  expect(b.query).toHaveBeenCalledTimes(1);
  batch.invalidate(a.client);
  await batch.insert(a.client, rows);
  expect(a.query).toHaveBeenCalledTimes(2);
});
test("validates the last row before dispatch and reports the nested path without data", async () => {
  const { client, exec } = fixture("Map(String, Nullable(UInt64))");
  const batch = insert("t", ["id"]);
  await expect(
    batch.insert(client, [{ id: [] }, { id: [["secret", -1n]] }]),
  ).rejects.toThrow(
    /^Expected Nullable\(UInt64\) for rows\[1\]\.id\[0\]\[1\]$/,
  );
  for (const invalid of [
    [{}],
    [{ id: [], extra: 1 }],
    Array(1),
    [{ id: null }],
    [{ id: [["\ud800", 1n]] }],
  ]) {
    await expect(batch.insert(client, invalid)).rejects.toMatchObject({
      _tag: "InvalidParameter",
    });
  }
  expect(exec).not.toHaveBeenCalled();
});
test("evicts failed preparation and never retries an uncertain write", async () => {
  const { client, query, exec } = fixture();
  const batch = insert("t", ["id"]);
  const run = () => batch.insert(client, [{ id: 1n }]);
  query.mockRejectedValueOnce(Error("disconnect"));
  await expect(run()).rejects.toMatchObject({ _tag: "TransportError" });
  expect(exec).not.toHaveBeenCalled();
  exec.mockRejectedValueOnce(Error("lost acknowledgement"));
  await expect(run()).rejects.toMatchObject({ _tag: "TransportError" });
  expect(query).toHaveBeenCalledTimes(2);
  expect(exec).toHaveBeenCalledTimes(1);
});
test("aborting one waiter leaves the shared description and other write intact", async () => {
  const { client, query, exec } = fixture();
  const batch = insert("t", ["id"]);
  const rows = [{ id: 1n }];
  await expect(
    batch.insert(client, rows, AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(query).not.toHaveBeenCalled();
  const controller = new AbortController();
  const cancelled = batch.insert(client, rows, controller.signal);
  const other = batch.insert(client, rows);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  await other;
  expect(query).toHaveBeenCalledTimes(1);
  expect(exec).toHaveBeenCalledTimes(1);
});

test("cancels the last metadata waiter and prepares again", async () => {
  const { client, exec, query } = fixture();
  const batch = insert("t", ["id"]);
  const controller = new AbortController();
  query.mockImplementationOnce(() => new Promise(() => {}));
  const write = batch.insert(client, [{ id: 1n }], controller.signal);
  controller.abort();
  await expect(write).rejects.toMatchObject({ name: "AbortError" });
  expect(query).toHaveBeenCalledWith(
    expect.objectContaining({
      abort_signal: expect.objectContaining({ aborted: true }),
    }),
  );
  expect(exec).not.toHaveBeenCalled();
  await batch.insert(client, [{ id: 2n }]);
  expect(query).toHaveBeenCalledTimes(2);
});

test("forwards upload cancellation and destroys the body without replay", async () => {
  const { client, exec } = fixture();
  const controller = new AbortController();
  const batch = insert("t", ["id"]);
  exec.mockImplementationOnce(async () => {
    controller.abort();
    throw Error("upload interrupted");
  });
  await expect(
    batch.insert(client, [{ id: 1n }], controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(exec).toHaveBeenCalledTimes(1);
  expect(exec).toHaveBeenCalledWith(
    expect.objectContaining({ abort_signal: controller.signal }),
  );
  expect(exec.mock.calls[0]![0].values.destroyed).toBe(true);
});

test("writes the same nested value that passed validation", async () => {
  const { client, bodies } = fixture("Array(UInt8)");
  let reads = 0;
  const id = Object.defineProperty([], 0, {
    enumerable: true,
    get: () => (++reads === 1 ? 1 : 300),
  });
  await insert("t", ["id"]).insert(client, [{ id }]);
  expect(reads).toBe(1);
  expect(bodies[0]!.subarray(-2)).toEqual(Buffer.from([1, 1]));
});

test("copies nested containers without copying their strings", async () => {
  const { client, bodies } = fixture("Array(Tuple(a String, b String))");
  class Pair {
    a = "1";
    b = "2";
  }
  const shared = new Pair();
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    await insert("t", ["id"]).insert(client, [
      { id: [shared, shared] as unknown as Value },
    ]);
    // Its native copies of large strings can exhaust memory.
    expect(clone).not.toHaveBeenCalled();
  } finally {
    clone.mockRestore();
  }
  expect(bodies[0]!.subarray(-9).toString("latin1")).toBe(
    "\x02\x011\x012\x011\x012",
  );
});

test("rejects nested values that are not plain data", async () => {
  const { client, exec } = fixture("Array(Array(String))");
  const cycle: unknown[] = [];
  cycle.push(cycle);
  const hole: unknown[] = [];
  hole.length = 2;
  for (const id of [
    cycle,
    [hole],
    [new Proxy([], {})],
    new Proxy([], {}),
    [() => {}],
    [Symbol()],
    [new Date()],
    [new Uint8Array(1)],
    new Map(),
  ])
    await expect(
      insert("t", ["id"]).insert(client, [{ id: id as Value }]),
    ).rejects.toMatchObject({ _tag: "InvalidParameter" });
  expect(exec).not.toHaveBeenCalled();
});

test("a late rejection cannot evict a newer preparation", async () => {
  const { client, query, exec } = fixture();
  const batch = insert("t", ["id"]);
  const started = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  exec.mockImplementationOnce(() => {
    started.resolve();
    return failed.promise;
  });
  const write = () => batch.insert(client, [{ id: 1n }]);
  const stale = write();
  await started.promise;
  batch.invalidate(client);
  await write();
  failed.reject(new ClickHouseError({ message: "stale header", code: "117" }));
  await expect(stale).rejects.toMatchObject({ _tag: "DatabaseRejected" });
  await write();
  expect(query).toHaveBeenCalledTimes(2);
  expect(exec).toHaveBeenCalledTimes(3);
});

test("groups on the server only when asked and always waits for the flush", async () => {
  const { client, exec } = fixture();
  const batch = insert("t", ["id"]);
  const rows = [{ id: 1n }];
  await batch.insert(client, rows);
  await batch.insert(client, rows, { asyncInsert: false });
  await batch.insert(client, rows, { asyncInsert: true });
  await batch.insert(client, rows, { asyncInsert: true });
  const settings = exec.mock.calls.map(
    ([call]) =>
      (call as unknown as { clickhouse_settings: Record<string, unknown> })
        .clickhouse_settings,
  );
  for (const plain of settings.slice(0, 2)) {
    expect(plain).toMatchObject({ async_insert: 0, wait_for_async_insert: 1 });
    expect(plain).not.toHaveProperty("insert_deduplication_token");
  }
  for (const grouped of settings.slice(2))
    expect(grouped).toMatchObject({
      async_insert: 1,
      wait_for_async_insert: 1,
      wait_end_of_query: 1,
      insert_deduplication_token: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  expect(settings[2]!.insert_deduplication_token).not.toBe(
    settings[3]!.insert_deduplication_token,
  );
});

test("takes the signal alone or among the options", async () => {
  const { client, exec } = fixture();
  const batch = insert("t", ["id"]);
  const { signal } = new AbortController();
  const rows = [{ id: 1n }];
  await batch.insert(client, rows, signal);
  await batch.insert(client, rows, { asyncInsert: true, signal });
  expect(exec).toHaveBeenCalledTimes(2);
  for (const [call] of exec.mock.calls)
    expect(call).toMatchObject({ abort_signal: signal });
  await expect(
    batch.insert(client, rows, {
      asyncInsert: true,
      signal: AbortSignal.abort(),
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(exec).toHaveBeenCalledTimes(2);
});

test("never resends an async insert that failed", async () => {
  const { client, exec } = fixture();
  exec.mockRejectedValueOnce(Error("lost acknowledgement"));
  await expect(
    insert("t", ["id"]).insert(client, [{ id: 1n }], { asyncInsert: true }),
  ).rejects.toMatchObject({ _tag: "TransportError" });
  expect(exec).toHaveBeenCalledTimes(1);
});
