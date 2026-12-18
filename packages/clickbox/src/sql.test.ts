import { expect, test, vi } from "vitest";
import type { ClickHouseClient } from "@clickhouse/client";
import { command, query } from "./index.ts";
import { definition, typeOf } from "./sql.ts";
import { decodeRows } from "./rows.ts";

test("integer parameters must be exact and in range", () => {
  const u64 = definition("UInt64");
  expect(u64.accepts(2n ** 64n - 1n)).toBe(true);
  for (const value of [1, -1n, 2n ** 64n, null, "1"])
    expect(u64.accepts(value)).toBe(false);
  expect(definition("UInt32").accepts(2 ** 32)).toBe(false);
  expect(definition("UInt32").accepts(1.1)).toBe(false);
});

const header = Buffer.from("\x01\x02id\x06UInt64");
const row = Buffer.alloc(8, 0xff);
const data = Buffer.concat([header, row]);
async function* bytes(...chunks: Buffer[]) {
  yield* chunks;
}
const collect = (...chunks: Buffer[]) =>
  Array.fromAsync(decodeRows(bytes(...chunks)));

test("handles every split across the RowBinary header and row", async () => {
  for (let i = 0; i <= data.length; i++) {
    expect(await collect(data.subarray(0, i), data.subarray(i))).toEqual([
      { id: 2n ** 64n - 1n },
    ]);
  }
  expect(await collect(header)).toEqual([]);
  await expect(collect(header.subarray(0, -1))).rejects.toThrow(/header/);
  await expect(collect(data.subarray(0, -1))).rejects.toThrow(/row/);
});

test("first row is available before the next chunk and break closes the source", async () => {
  let closed = false;
  async function* source() {
    try {
      yield data;
      throw Error("read ahead");
    } finally {
      closed = true;
    }
  }
  for await (const result of decodeRows(source())) {
    expect(result.id).toBe(2n ** 64n - 1n);
    break;
  }
  expect(closed).toBe(true);
});

test("carries partial rows between chunks without dropping complete rows", async () => {
  const zero = Buffer.alloc(8);
  expect(
    await collect(
      Buffer.concat([data, zero.subarray(0, 3)]),
      zero.subarray(3),
      row,
    ),
  ).toEqual([{ id: 2n ** 64n - 1n }, { id: 0n }, { id: 2n ** 64n - 1n }]);
});

test("reject ambiguous or unsupported metadata even for empty results", async () => {
  for (const bad of [
    "\x02\x02id\x02id\x06UInt64\x06UInt64",
    "\x01\x02id\x04UUID",
    "\x00",
    "\x01\x09__proto__\x06UInt64",
  ])
    await expect(collect(Buffer.from(bad))).rejects.toThrow();
  for (const type of [
    "UInt64(1)",
    "Nullable(UInt64)",
    "String(",
    "UInt64 junk",
  ])
    expect(() => typeOf(type)).toThrow();
});

test("String accepts UTF-8 text and rejects binary data without replacement", async () => {
  const prefix = Buffer.from("\x01\x01v\x06String");
  await expect(collect(prefix, Buffer.from([1, 255]))).rejects.toThrow();
  expect(await collect(prefix, Buffer.from([3, 239, 187, 191]))).toEqual([
    { v: "\uFEFF" },
  ]);
  expect(definition("String").accepts("\ud800")).toBe(false);
});

test("keeps transport, unsupported types and malformed data distinct", async () => {
  const q = query("SELECT id FROM t", {});
  for (const [chunk, expected] of [
    [Buffer.from("\x01\x02id\x04UUID"), "UnsupportedType"],
    [Buffer.from("\x01"), "MalformedResponse"],
    [undefined, "TransportError"],
  ] as const) {
    const client = {
      exec: async () => {
        if (!chunk) throw new Error("connection closed");
        return { stream: bytes(chunk) };
      },
    } as unknown as ClickHouseClient;
    await expect(q.run(client, {})).rejects.toMatchObject({ _tag: expected });
  }
});

test("enforces signed, unsigned and floating point binding ranges", () => {
  for (const bits of [8, 16, 32]) {
    const signed = definition("Int" + bits),
      limit = 2 ** (bits - 1);
    expect(signed.accepts(-limit)).toBe(true);
    expect(signed.accepts(limit)).toBe(false);
    expect(signed.accepts(-limit - 1)).toBe(false);
    expect(definition("UInt" + bits).accepts(2 * limit)).toBe(false);
  }
  expect(definition("Int64").accepts(-(2n ** 63n))).toBe(true);
  expect(definition("Int64").accepts(2n ** 63n)).toBe(false);
  expect(definition("Float64").accepts(1.5)).toBe(true);
  expect(definition("Float64").accepts(Infinity)).toBe(false);
});

test("commands validate before dispatch and never retry an uncertain write", async () => {
  const insert = command("INSERT INTO t (id) VALUES ({id:UInt64})", {
    id: "UInt64",
  });
  const send = vi.fn().mockRejectedValue(Error("connection lost"));
  const client = { command: send } as unknown as ClickHouseClient;
  for (const input of [
    {} as Record<string, never>,
    { id: 1 },
    { id: "1" },
    { id: -1n },
    { id: 2n ** 64n },
  ] as const)
    await expect(insert.execute(client, input)).rejects.toMatchObject({
      _tag: "InvalidParameter",
    });
  await expect(
    insert.execute(client, { id: 1n }, AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(send).not.toHaveBeenCalled();
  await expect(insert.execute(client, { id: 1n })).rejects.toMatchObject({
    _tag: "TransportError",
  });
  expect(send).toHaveBeenCalledTimes(1);
});
