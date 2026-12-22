import { expect, test, vi } from "vitest";
import type { ClickHouseClient } from "@clickhouse/client";
import { command, query } from "./index.ts";
import { definition, typeOf, resultDefinition, resultType } from "./sql.ts";
import { decodeRows } from "./rows.ts";

test("integer parameters must be exact and in range", () => {
  const u64 = definition("UInt64");
  expect(u64.accepts(2n ** 64n - 1n)).toBe(true);
  for (const value of [1, -1n, 2n ** 64n, null, "1"])
    expect(u64.accepts(value)).toBe(false);
  expect(definition("UInt32").accepts(2 ** 32)).toBe(false);
  expect(definition("UInt32").accepts(1.1)).toBe(false);
});

test("an Enum parameter accepts only its names", () => {
  const status = definition("Enum('open','it\\'s', 'a''b', 'x\\\\y', '')");
  expect(status.ts).toBe(`"open" | "it's" | "a'b" | "x\\\\y" | ""`);
  for (const value of ["open", "it's", "a'b", "x\\y", ""])
    expect(status.accepts(value), value).toBe(true);
  for (const value of ["Open", "closed", 1, null, undefined, ["open"]])
    expect(status.accepts(value)).toBe(false);
  expect(definition("Enum8( 'a'=-1 ,'b' = 2)").sql).toBe(
    "Enum8('a' = -1, 'b' = 2)",
  );
  expect(typeOf("Nullable(Enum16('a', 'b'))")).toBe('"a" | "b" | null');
  expect(typeOf("Array(Enum('a', 'b'))")).toBe('ReadonlyArray<"a" | "b">');
  // Results keep their wider type, because the column can gain names.
  expect(resultType("Nullable(Enum8('a' = 1))")).toBe("string | null");
  for (const type of [
    "Enum",
    "Enum()",
    "Enum('a',)",
    "Enum('a' 'b')",
    "Enum('a', 'a')",
    "Enum('a' = 1.5)",
    "Enum('a' = 1, b)",
    "Enum('\\x41')",
    "Enum32('a')",
    "LowCardinality(Enum('a'))",
    "Tuple(Enum('a'), UInt8)",
    "Array(Tuple(state Nullable(Enum('a')), n UInt8))",
    "Map(String, Enum('a'))",
  ])
    expect(() => definition(type), type).toThrow("Unsupported ClickHouse type");
});

test("an Enum name cannot look like a number, which ClickHouse would match by number", () => {
  const numbers =
    "1 01 +1 -1 300 1.0 1e1 .5 E1 - 1.0.0 inf -Infinity NaN nan(1)";
  for (const name of numbers.split(" "))
    expect(() => definition(`Array(Enum('a', '${name}'))`), name).toThrow(
      `Enum name '${name}' could match a number`,
    );
  const names = " e 7d 1a 0x1 10-20 2026-01-01 v1.0 info nano";
  for (const name of names.split(" "))
    expect(definition(`Enum('${name}')`).accepts(name), name).toBe(true);
});

test("a command cannot bind an Enum, even when compiled", () => {
  for (const type of ["Enum('a')", "Array(Nullable(Enum8('a' = 1)))"])
    expect(() => command({ compiled: "SELECT 1" }, { p: type })).toThrow(
      "Parameter p cannot be an Enum in an INSERT",
    );
});

test("a raw query cannot bind an Enum, which needs compiled SQL", async () => {
  const params = { status: "Enum('open', 'closed')" };
  expect(() => query("SELECT {status:Enum('open', 'closed')}", params)).toThrow(
    "requires compiled SQL",
  );
  const compiled = query({ compiled: "SELECT 1" }, params);
  const exec = vi.fn();
  await expect(
    compiled.run({ exec } as unknown as ClickHouseClient, { status: "opne" }),
  ).rejects.toMatchObject({ _tag: "InvalidParameter" });
  expect(exec).not.toHaveBeenCalled();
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

test("a result contract mismatch names each column and both types", async () => {
  const header = Buffer.from(
    "\x02\x02id\x04name\x06UInt32\x10Nullable(String)",
  );
  const check = (expected: Record<string, string>) =>
    Array.fromAsync(decodeRows(bytes(header), expected));
  expect(await check({ id: "UInt32", name: "Nullable(String)" })).toEqual([]);
  await expect(check({ id: "UInt64", name: "String" })).rejects.toMatchObject({
    _tag: "MalformedResponse",
    message:
      "ClickHouse result schema differs from the expected columns: " +
      "id is UInt32, expected UInt64; name is Nullable(String), expected String",
  });
  await expect(check({ id: "UInt32", total: "UInt8" })).rejects.toMatchObject({
    _tag: "MalformedResponse",
    message:
      "ClickHouse result schema differs from the expected columns: " +
      "name is Nullable(String), not expected; total is missing, expected UInt8",
  });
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
  ["Array(UInt128)", "ReadonlyArray<bigint>"],
  ["Map(String, Int128)", "ReadonlyArray<readonly [string, bigint]>"],
  ["LowCardinality(FixedString(16))", "Uint8Array"],
  ["Variant(String, UInt64)", "unknown"],
])("keeps %s output codecs independent from bindings", (type, ts) => {
  expect(resultType(type)).toBe(ts);
  expect(() => definition(type)).toThrow();
});

test.each([
  "JSON(max_dynamic_paths=8)",
  "JSON(max_dynamic_types = 4, max_dynamic_paths = 8)",
  "JSON(SKIP a, SKIP `b c`.d, SKIP REGEXP '^x\\'),y UInt8')",
])("reads %s as plain JSON", (type) => {
  expect(resultDefinition(type).sql).toBe("JSON");
  expect(resultType(type)).toBe("unknown");
  expect(resultType(`Array(Nullable(${type}))`)).toBe(
    "ReadonlyArray<unknown | null>",
  );
  expect(() => definition(type)).toThrow("Unsupported");
});

// The server sends the value of a typed path without its type.
test.each([
  "JSON(a UInt8)",
  "JSON(max_dynamic_paths=8, `skip` String, SKIP b)",
  "JSON(SKIP a, b JSON(SKIP c))",
  "JSON(SKIP REGEXP 'a', `max_dynamic_paths` UInt8)",
  "Variant(String, JSON(SKIP a))",
])("refuses %s", (type) => {
  expect(() => resultType(type)).toThrow("Unsupported ClickHouse type");
});

// ClickHouse 25.11+ ends a failed 200 response with this tagged block.
const tag = "wcfixykxqupenzcj";
const marker = "\r\n__exception__\r\n";
const message =
  "Code: 395. DB::Exception: boom: while executing 'FUNCTION throwIf()'. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.8.68.13 (official build))";
const failure = Buffer.from(
  marker +
    tag +
    "\r\n" +
    message +
    "\n" +
    (message.length + 1) +
    " " +
    tag +
    marker,
);
async function streamed(chunks: Buffer[], headers: Record<string, string>) {
  const client = {
    exec: async () => ({
      stream: (async function* () {
        yield* chunks;
        // The server breaks the connection after the block.
        throw Error("aborted");
      })(),
      response_headers: headers,
    }),
  } as unknown as ClickHouseClient;
  const rows: unknown[] = [];
  try {
    for await (const r of query("SELECT 1", {}).stream(client, {}))
      rows.push(r);
  } catch (error) {
    return { rows, error };
  }
  return { rows };
}
const tagged = { "x-clickhouse-exception-tag": tag };
const rejected = {
  _tag: "DatabaseRejected",
  cause: expect.objectContaining({
    code: "395",
    type: "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO",
    message: expect.stringContaining("boom"),
  }),
};

test("never decodes a tagged exception block, wherever the chunks split", async () => {
  const payload = Buffer.concat([data, failure]);
  for (let i = 0; i <= payload.length; i++) {
    const result = await streamed(
      [payload.subarray(0, i), payload.subarray(i)],
      tagged,
    );
    expect(result).toEqual({
      rows: [{ id: 2n ** 64n - 1n }],
      error: expect.anything(),
    });
    expect(result.error).toMatchObject(rejected);
  }
  const bytewise = await streamed(
    [...payload].map((b) => Buffer.from([b])),
    tagged,
  );
  expect(bytewise.rows).toEqual([{ id: 2n ** 64n - 1n }]);
  expect(bytewise.error).toMatchObject(rejected);
});

test("reports an exception that directly follows the header", async () => {
  const result = await streamed([Buffer.concat([header, failure])], tagged);
  expect(result.rows).toEqual([]);
  expect(result.error).toMatchObject(rejected);
});

test("a truncated exception block still never reaches the decoder", async () => {
  const cut = (end: number) =>
    streamed([Buffer.concat([data, failure.subarray(0, end)])], tagged);
  const partial = await cut(-20);
  expect(partial.rows).toEqual([{ id: 2n ** 64n - 1n }]);
  expect(partial.error).toMatchObject(rejected);
  const opening = await cut(marker.length + tag.length + 2);
  expect(opening.rows).toEqual([{ id: 2n ** 64n - 1n }]);
  expect(opening.error).toMatchObject({ _tag: "TransportError" });
});

test("String values resembling the block decode as data", async () => {
  const text = (value: string) =>
    Buffer.concat([Buffer.from([value.length]), Buffer.from(value)]);
  const values = [marker + tag.slice(0, 5), marker + "x".repeat(16), "\r"];
  const payload = Buffer.concat([
    Buffer.from("\x01\x01s\x06String"),
    ...values.map(text),
  ]);
  const expected = values.map((s) => ({ s }));
  // Without the 25.11+ tag a marker match would be unsound, so nothing changes.
  const plain = await streamed([payload, failure], {});
  expect(plain.rows.slice(0, 3)).toEqual(expected);
  expect(plain.error).toBeDefined();
  for (let i = 0; i <= payload.length; i++) {
    const split = await streamed(
      [payload.subarray(0, i), payload.subarray(i), failure],
      tagged,
    );
    expect(split.rows).toEqual(expected);
    expect(split.error).toMatchObject(rejected);
  }
});
