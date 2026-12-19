import { expect, test, vi } from "vitest";
import type { ClickHouseClient } from "@clickhouse/client";
import { command, query } from "./index.ts";
import { definition, typeOf, resultType } from "./sql.ts";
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
    "\x01\x02id\x07Unknown",
    "\x00",
    "\x01\x09__proto__\x06UInt64",
  ])
    await expect(collect(Buffer.from(bad))).rejects.toThrow();
  for (const type of [
    "UInt64(1)",
    "Nullable(Array(UInt64))",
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
    [Buffer.from("\x01\x02id\x07Unknown"), "UnsupportedType"],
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
  const insert = command("INSERT INTO t (id) SELECT {id:UInt64}", {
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

test.each([
  ["Bool", true, 1],
  ["UUID", "00000000-0000-0000-0000-000000000000", "abc"],
  ["Float32", 2 ** -149, 2 ** -151],
  ["Float32", -0, 2 ** 128],
  ["Float32", 1.1, Infinity],
  ["Date", "2149-06-06", "2149-06-07"],
  ["Date32", "1900-01-01", "1900-02-29"],
  ["Date32", "2000-02-29", "2000-02-30"],
  ["DateTime", "2106-02-07T06:28:15Z", "2106-02-07T06:28:16Z"],
  ["DateTime64(0)", "1900-01-01T00:00:00Z", "1899-12-31T23:59:59Z"],
  ["DateTime64(3)", "2024-02-29T12:00:00.123Z", "2024-02-29T12:00:00.1234Z"],
  [
    "DateTime64(6)",
    "2024-02-29T12:00:00.000000Z",
    "2024-02-29T24:00:00.000000Z",
  ],
  [
    "DateTime64(9)",
    "2262-04-11T23:47:16.854775807Z",
    "2262-04-11T23:47:16.854775808Z",
  ],
  ["Decimal32(2)", "-9999999.99", "10000000"],
  ["Decimal64(18)", "0.5", "1.0"],
  ["Decimal128(2)", "0", "1.234"],
  ["Decimal256(0)", "9".repeat(76), "1e10"],
  ["Nullable(String)", null, undefined],
  ["LowCardinality(Nullable(String))", "\\N", 1],
  ["Array(Nullable(UInt64))", [null, 2n], Array(1)],
  ["Tuple(String, UInt64)", ["", 1n], [""]],
  [
    "Tuple(id UUID, active Bool)",
    { id: "550E8400-E29B-41D4-A716-446655440000", active: true },
    { active: true },
  ],
  [
    "Map(UInt64, Array(String))",
    [
      [1n, []],
      [1n, [""]],
    ],
    [[1, []]],
  ],
] as const)("validates %s", (type, valid, invalid) => {
  expect(definition(type).accepts(valid)).toBe(true);
  expect(definition(type).accepts(invalid)).toBe(false);
});

test("rejects invalid nesting, precision and names", () => {
  for (const name of [
    "Nullable(Nullable(String))",
    "Map(Nullable(String), String)",
    "Map(Float32, UInt8)",
    "Tuple()",
    "Tuple(a UInt32,a String)",
    "Tuple(__proto__ String)",
    "Tuple(id String,UInt8)",
    "Decimal(77,0)",
    "Decimal(2,3)",
    "DateTime64(10)",
    "Array(".repeat(32) + "String" + ")".repeat(32),
  ])
    expect(() => definition(name)).toThrow();
});

test("decodes nested UTF-8 and null flags across every byte boundary", async () => {
  const name = "Array(Nullable(String))";
  const prefix = Buffer.concat([
    Buffer.from([1, 1, 120, name.length]),
    Buffer.from(name),
  ]);
  const bytes = Buffer.concat([prefix, Buffer.from([2, 1, 0, 2, 207, 128])]);
  for (let i = 0; i <= bytes.length; i++)
    expect(await collect(bytes.subarray(0, i), bytes.subarray(i))).toEqual([
      { x: [null, "π"] },
    ]);
  for (const body of [
    [1, 2],
    [1, 0, 1, 255],
    [2, 1],
  ])
    await expect(collect(prefix, Buffer.from(body))).rejects.toThrow();
});

test("reports the invalid nested field before dispatch without exposing its value", async () => {
  const exec = vi.fn();
  const q = query(
    "SELECT {items:Array(Tuple(id UInt64, tags Array(String)))} AS items",
    { items: "Array(Tuple(id UInt64, tags Array(String)))" },
  );
  await expect(
    q.run({ exec } as unknown as ClickHouseClient, {
      items: [
        { id: 1n, tags: ["ok"] },
        { id: "sensitive", tags: [] },
      ],
    }),
  ).rejects.toMatchObject({
    _tag: "InvalidParameter",
    message: "Expected UInt64 for items[1].id",
  });
  expect(exec).not.toHaveBeenCalled();
});

test("raw factories reject bindings that require compiler casts", () => {
  for (const t of [
    "DateTime",
    "DateTime64(9)",
    "DateTime('Asia/Tokyo')",
    "Array(Decimal(38,9))",
  ]) {
    const sql = "SELECT {x:" + t + "} AS x /* {x:DateTime('UTC')} */";
    expect(() => query(sql, { x: t })).toThrow("requires compiled SQL");
    expect(() => command("INSERT INTO t " + sql, { x: t })).toThrow(
      "requires compiled SQL",
    );
  }
});

test("checks a supplied result contract before even an empty stream yields", async () => {
  await expect(
    Array.fromAsync(decodeRows(bytes(header), { id: "UInt32" })),
  ).rejects.toThrow(/schema/);
  await expect(
    Array.fromAsync(decodeRows(bytes(data), { other: "UInt64" })),
  ).rejects.toThrow(/schema/);
  expect(
    await Array.fromAsync(decodeRows(bytes(data), { id: "UInt64" })),
  ).toEqual([{ id: 2n ** 64n - 1n }]);
});

test.each([
  ["Nullable(IPv4)", "string | null"],
  ["Nullable(Enum8('ok' = 1))", "string | null"],
  ["Array(UInt128)", "ReadonlyArray<bigint>"],
  ["Map(String, Int128)", "ReadonlyArray<readonly [string, bigint]>"],
  ["LowCardinality(FixedString(16))", "Uint8Array"],
  ["Variant(String, UInt64)", "unknown"],
])("keeps %s output codecs independent from bindings", (type, ts) => {
  expect(resultType(type)).toBe(ts);
  expect(() => definition(type)).toThrow();
});
