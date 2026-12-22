import * as binary from "@clickhouse/rowbinary/writer";
import { setImmediate } from "node:timers/promises";
import { types } from "node:util";
import { definition, type Definition, type Fields, type Value } from "./sql.ts";
import { InvalidParameter, UnsupportedType } from "./errors.ts";
import { invalidValue } from "./bindings.ts";

const scalars = {
  Int8: binary.writeInt8,
  Int16: binary.writeInt16,
  Int32: binary.writeInt32,
  Int64: binary.writeInt64,
  UInt8: binary.writeUInt8,
  UInt16: binary.writeUInt16,
  UInt32: binary.writeUInt32,
  UInt64: binary.writeUInt64,
  Float32: binary.writeFloat32,
  Float64: binary.writeFloat64,
  Bool: binary.writeBool,
  String: binary.writeString,
};

// Only called after the corresponding Definition has accepted the value.
function writer(type: Definition): binary.Writer<Value> {
  if (Object.hasOwn(scalars, type.kind))
    return scalars[type.kind as keyof typeof scalars] as binary.Writer<Value>;
  const children = type.children.map(writer);
  const first = children[0]!;
  switch (type.kind) {
    case "UUID":
      return (s, v) => binary.writeUUID(s, binary.parseUUID(v as string));
    case "Date":
    case "Date32":
    case "DateTime": {
      const write =
        type.kind === "Date"
          ? binary.writeDate
          : type.kind === "Date32"
            ? binary.writeDate32
            : binary.writeDateTime;
      return (s, v) => write(s, new Date(v as string));
    }
    case "DateTime64": {
      const write = binary.writeDateTime64(type.scale!);
      return (s, v) => {
        const text = v as string;
        write(s, [
          new Date(text.slice(0, 19) + "Z"),
          Number(text.slice(20, -1).padEnd(9, "0")),
        ]);
      };
    }
    case "Decimal": {
      const p = type.precision!;
      const write =
        p <= 9
          ? binary.writeDecimal32
          : p <= 18
            ? binary.writeDecimal64
            : p <= 38
              ? binary.writeDecimal128
              : binary.writeDecimal256;
      return (s, v) => write(s, binary.parseDecimal(v as string, type.scale!));
    }
    case "LowCardinality":
      return first;
    case "Nullable":
      return binary.writeNullable(first);
    case "Array":
      return binary.writeArray(first) as binary.Writer<Value>;
    case "Tuple":
      return (s, v) => {
        for (const [i, write] of children.entries())
          write(s, (v as Record<string, Value>)[type.names[i] ?? i]!);
      };
    // writeMap takes a JS Map, which would discard duplicate keys.
    case "Map":
      return (s, v) => {
        const pairs = v as readonly (readonly [Value, Value])[];
        binary.writeUVarint(s, pairs.length);
        for (const [k, value] of pairs) {
          first(s, k);
          children[1]!(s, value);
        }
      };
    default:
      throw new UnsupportedType("Unsupported INSERT type " + type.sql);
  }
}

// Copy the arrays and objects of a value, so that getters cannot change it
// between the check and the write.
// structuredClone also copies every string, into memory outside the heap that
// is slow to be reused. Many large rows at once could then exhaust it.
function snapshot(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol")
      throw new TypeError("Expected plain data");
    return value;
  }
  // A value can hold the same object several times, or itself.
  if (seen.has(value)) return seen.get(value);
  if (!types.isProxy(value) && Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    const { length } = value;
    for (let i = 0; i < length; i++) {
      // No type accepts a hole. Keep the first one and skip the rest.
      if (!Object.hasOwn(value, i)) {
        copy.length = length;
        break;
      }
      copy.push(snapshot(value[i], seen));
    }
    return copy;
  }
  if (
    types.isProxy(value) ||
    Object.prototype.toString.call(value) !== "[object Object]"
  )
    return structuredClone(value);
  const copy = {};
  seen.set(value, copy);
  for (const key of Object.keys(value))
    // Assigning to __proto__ would not create a property.
    Object.defineProperty(copy, key, {
      value: snapshot((value as Record<string, unknown>)[key], seen),
      enumerable: true,
    });
  return copy;
}

export function encoder(fields: Fields) {
  const columns = Object.entries(fields).map(([name, sql]) => {
    const type = definition(sql);
    return { name, sql, type, write: writer(type) };
  });
  const header = Buffer.concat(
    Array.from(
      binary.writeRows((s) => {
        binary.writeUVarint(s, columns.length);
        for (const c of columns) binary.writeString(s, c.name);
        for (const c of columns) binary.writeString(s, c.sql);
      })([null], 1024),
    ),
  );
  // Returns the rows without the header, so several calls can share one body.
  const encode = async (
    rows: readonly Record<string, Value>[],
    signal?: Pick<AbortSignal, "throwIfAborted">,
    maxBytes = Infinity,
  ) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let latest = -1;
    const tooLarge = () =>
      new InvalidParameter(
        "These rows take more than maxBufferedBytes (" + maxBytes + ")",
      );
    const write = binary.writeRows<number>((s, i) => {
      // The driver writes a row again, in a buffer twice the size, when it did
      // not fit. Stop once the smaller buffer was already past the limit.
      if (i === latest && s.buf.length / 2 >= maxBytes) throw tooLarge();
      latest = i;
      const row = rows[i];
      if (
        !Object.hasOwn(rows, i) ||
        !row ||
        typeof row !== "object" ||
        Array.isArray(row) ||
        Reflect.ownKeys(row).length !== columns.length
      )
        throw new InvalidParameter(
          "Expected exactly the INSERT columns for rows[" + i + "]",
        );
      for (const { name, type, write } of columns) {
        let value = Object.hasOwn(row, name) ? row[name] : undefined;
        // Nested getters must not supply one value to accepts() and another
        // to the unchecked binary writers. Snapshot only container values.
        if (value !== null && typeof value === "object") {
          try {
            value = snapshot(value) as Value;
          } catch {
            throw new InvalidParameter(
              "Expected plain data for rows[" + i + "]." + name,
            );
          }
        }
        if (value === undefined || !type.accepts(value))
          throw invalidValue(type, value, "rows[" + i + "]." + name);
        write(s, value);
      }
    });
    for (const chunk of write(rows.keys(), 64 * 1024)) {
      // The driver allocates 64 KiB even for one small row. Copy a chunk that
      // leaves most of its buffer empty, before other calls can run, so that a
      // burst of them does not hold a buffer each.
      const sparse = chunk.length < chunk.buffer.byteLength / 2;
      chunks.push(sparse ? Buffer.from(chunk) : chunk);
      bytes += chunk.length;
      // Stop here rather than hold rows that can never be sent.
      if (bytes > maxBytes) throw tooLarge();
      if (signal && chunks.length % 16 === 0) {
        await setImmediate();
        signal.throwIfAborted();
      }
    }
    return chunks;
  };
  return { header, encode };
}
export type RowEncoder = ReturnType<typeof encoder>;
