import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { parseSql } from "./parser.ts";

// ClickHouse keeps text as bytes, and prints one that is not UTF-8 as it is. A
// string cannot hold it, so reading it as text gives "\uFFFD" for all of them.
// Read every definition with `definitionText` and `DefinitionText`.

/**
 * Selects a definition, or a part of one, for `DefinitionText`. The result is
 * the text itself unless it has bytes that are not UTF-8.
 */
export const definitionText = (sql: string) =>
  `if(isValidUTF8(${sql}) AND NOT startsWith(${sql}, '\\0'), ${sql}, concat('\\0', hex(${sql})))`;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const character = (bytes: Uint8Array) => {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
};

/**
 * SQL from its bytes. The ones that are not UTF-8 can only be between quotes,
 * where `\xFF` is the same byte.
 */
export function sqlFrom(hex: string) {
  const bytes = Buffer.from(hex, "hex");
  const whole = character(bytes);
  if (whole !== undefined) return whole;
  let sql = "";
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i]!;
    const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    const text = character(bytes.subarray(i, i + length));
    sql += text ?? "\\x" + lead.toString(16).toUpperCase().padStart(2, "0");
    i += text === undefined ? 1 : length;
  }
  return sql;
}

/** What `definitionText` selected, as SQL. */
export const DefinitionText = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (text: string) =>
        text.startsWith("\0") ? sqlFrom(text.slice(1)) : text,
      encode: (text: string) => text,
    }),
  ),
);

const escapes = /\\(?:x([89A-F][0-9A-F])|[^])/g;
/** Whether `sqlFrom` wrote a byte that is not UTF-8 in this SQL. */
export const hasBytes = (sql: string) =>
  [...sql.matchAll(escapes)].some(([, byte]) => byte);

// The parser's tree is text as well. Half of a surrogate pair is in no valid
// text, so it can stand for a byte there.
const half = 0xdc00;
const mapText = (value: unknown, change: (text: string) => string): unknown =>
  typeof value === "string"
    ? change(value)
    : Array.isArray(value)
      ? value.map((item) => mapText(item, change))
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, mapText(v, change)]),
          )
        : value;

/**
 * The tree of a definition, in which bytes that are not UTF-8 still differ. Use
 * it to compare definitions.
 */
export const parseExact = Effect.fn("SQL.parseExact")(function* (sql: string) {
  if (!hasBytes(sql)) return yield* parseSql(sql);
  // The parser cannot read a half, so give it characters that the SQL lacks.
  let first = 0xe000;
  const used = new Set([...sql].map((c) => c.codePointAt(0)! >> 8));
  while (used.has(first >> 8)) first += 0x100;
  const tree = yield* parseSql(
    sql.replace(escapes, (escape, byte?: string) =>
      byte ? String.fromCodePoint(first + parseInt(byte, 16)) : escape,
    ),
  );
  return mapText(tree, (text) =>
    text.replace(/[^]/gu, (c) => {
      const byte = c.codePointAt(0)! - first;
      return byte >= 0x80 && byte <= 0xff
        ? String.fromCharCode(half + byte)
        : c;
    }),
  ) as typeof tree;
});

/** Text from such a tree, already escaped for quotes, as SQL. */
export const unmarked = (text: string) =>
  text.replace(
    /[\uDC80-\uDCFF]/gu,
    (mark) => "\\x" + (mark.charCodeAt(0) - half).toString(16).toUpperCase(),
  );
