import { MalformedResponse } from "./errors.ts";
import {
  Cursor,
  type Reader,
  readUInt8,
  readUUID,
  formatUUID,
  formatDecimal,
  readDateTime64,
  advance,
  readUVarint,
  compileRowBinaryWithNamesAndTypes,
  formatIPv4,
  formatIPv6,
  readIPv4,
  readIPv6,
  NeedMoreData,
  streamRowBatches,
} from "@clickhouse/rowbinary";
import {
  type Definition,
  resultDefinition,
  validNames,
  resultReader as reader,
  type Fields,
} from "./sql.ts";

// ClickHouse String is bytes. Clickbox text must round-trip without replacement.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function readText(cursor: Cursor) {
  const size = readUVarint(cursor);
  const start = advance(cursor, size);
  return utf8.decode(cursor.buf.subarray(start, start + size));
}

function compile(type: Definition): Reader<unknown> {
  const children = type.children.map(compile);
  const first = children[0]!;
  switch (type.kind) {
    case "IPv4":
      return (c) => formatIPv4(readIPv4(c));
    case "IPv6":
      return (c) => formatIPv6(readIPv6(c));
    case "FixedString":
      return (c) => {
        const start = advance(c, type.precision!);
        return new Uint8Array(c.buf.subarray(start, start + type.precision!));
      };
    case "String":
      return readText;
    case "UUID":
      return (c) => formatUUID(readUUID(c));
    case "Bool":
    case "Nullable":
      return (c) => {
        const byte = readUInt8(c);
        if (byte > 1) throw Error("Invalid binary flag");
        return type.kind === "Bool" ? byte === 1 : byte ? null : first(c);
      };
    case "LowCardinality":
      return first;
    case "Decimal": {
      const read = reader(type.sql);
      return (c) => formatDecimal(read(c) as [bigint, number]);
    }
    case "Date":
    case "Date32":
    case "DateTime": {
      const read = reader(type.kind);
      return (c) => {
        const iso = (read(c) as Date).toISOString();
        return type.kind === "DateTime"
          ? iso.slice(0, 19) + "Z"
          : iso.slice(0, 10);
      };
    }
    case "DateTime64": {
      const scale = type.scale!;
      const read = readDateTime64(scale);
      return (c) => {
        const [date, nanos] = read(c);
        return (
          date.toISOString().slice(0, 19) +
          (scale ? "." + String(nanos).padStart(9, "0").slice(0, scale) : "") +
          "Z"
        );
      };
    }
    case "Tuple":
      return type.names.length
        ? (c) =>
            Object.fromEntries(type.names.map((n, i) => [n, children[i]!(c)]))
        : (c) => children.map((read) => read(c));
    case "Map":
    case "Array": {
      const item =
        type.kind === "Array"
          ? first
          : (c: Cursor) => [first(c), children[1]!(c)];
      return (c) => {
        const count = readUVarint(c),
          values: unknown[] = [];
        for (let i = 0; i < count; i++) values.push(item(c));
        return values;
      };
    }
    default:
      return reader(type.sql);
  }
}
function resolveType(type: string) {
  return compile(resultDefinition(type));
}

// Keep the same iterator across the header and body, including any bytes
// following the header in the first chunk. Early return closes the source.
async function* body(first: Buffer, rest: AsyncIterable<Buffer>) {
  if (first.length) yield first;
  yield* rest;
}

export async function* decodeRows(
  source: AsyncIterable<Buffer>,
  expected?: Readonly<Fields>,
) {
  async function* bytes() {
    yield* source;
  }
  const chunks = bytes();
  let header: Buffer | undefined;
  for await (const chunk of chunks) {
    header = header ? Buffer.concat([header, chunk]) : chunk;
    const cursor = new Cursor(header);
    let compiled;
    try {
      compiled = compileRowBinaryWithNamesAndTypes(cursor, resolveType);
    } catch (cause) {
      if (cause === NeedMoreData) continue;
      throw cause;
    }
    if (!validNames(compiled.names))
      throw Error("Invalid or duplicate result columns");
    if (expected) {
      const canonical = (type: string) => resultDefinition(type).sql;
      const differences = compiled.names.flatMap((name, i) => {
        const actual = compiled.types[i]!;
        if (!Object.hasOwn(expected, name))
          return [`${name} is ${actual}, not expected`];
        const wanted = expected[name]!;
        return canonical(wanted) === canonical(actual)
          ? []
          : [`${name} is ${actual}, expected ${wanted}`];
      });
      for (const name of Object.keys(expected))
        if (!compiled.names.includes(name))
          differences.push(`${name} is missing, expected ${expected[name]}`);
      if (differences.length)
        throw new MalformedResponse(
          "ClickHouse result schema differs from the expected columns: " +
            differences.join("; "),
        );
    }
    const remaining = body(header.subarray(cursor.pos), chunks);
    for await (const batch of streamRowBatches(remaining, compiled.readRow)) {
      yield* batch as Record<string, unknown>[];
    }
    return;
  }
  throw Error("Truncated RowBinary header");
}
