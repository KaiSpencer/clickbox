import {
  Cursor,
  advance,
  readUVarint,
  compileRowBinaryWithNamesAndTypes,
  createTypeReaderCache,
  NeedMoreData,
  streamRowBatches,
} from "@clickhouse/rowbinary";
import { definition, validNames, type Scalar } from "./sql.ts";

// ClickHouse String is bytes. Clickbox text must round-trip without replacement.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function readText(cursor: Cursor) {
  const size = readUVarint(cursor);
  const start = advance(cursor, size);
  return utf8.decode(cursor.buf.subarray(start, start + size));
}
const reader = createTypeReaderCache();
function resolveType(type: string) {
  definition(type);
  return type === "String" ? readText : reader(type);
}

// Keep the same iterator across the header and body, including any bytes
// following the header in the first chunk. Early return closes the source.
async function* body(first: Buffer, rest: AsyncIterable<Buffer>) {
  if (first.length) yield first;
  yield* rest;
}

export async function* decodeRows(source: AsyncIterable<Buffer>) {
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
    const remaining = body(header.subarray(cursor.pos), chunks);
    for await (const batch of streamRowBatches(remaining, compiled.readRow)) {
      yield* batch as Record<string, Scalar>[];
    }
    return;
  }
  throw Error("Truncated RowBinary header");
}
