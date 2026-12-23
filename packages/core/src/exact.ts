import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { DatabaseShape } from "./index.ts";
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

const escaped = (byte: number) =>
  "\\x" + byte.toString(16).toUpperCase().padStart(2, "0");
// Half of a surrogate pair is in no valid text, so it can stand for a byte.
const half = 0xdc00;
const marked = (byte: number) => String.fromCharCode(half + byte);

/**
 * SQL from its bytes. The ones that are not UTF-8 can only be between quotes,
 * where `\xFF` is the same byte.
 */
export function sqlFrom(hex: string, write = escaped) {
  const bytes = Buffer.from(hex, "hex");
  const whole = character(bytes);
  if (whole !== undefined) return whole;
  let sql = "";
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i]!;
    const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    const text = character(bytes.subarray(i, i + length));
    sql += text ?? write(lead);
    i += text === undefined ? 1 : length;
  }
  return sql;
}

const selected = (write: (byte: number) => string) =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        decode: (text: string) =>
          text.startsWith("\0") ? sqlFrom(text.slice(1), write) : text,
        encode: (text: string) => text,
      }),
    ),
  );
/** What `definitionText` selected, as SQL. */
export const DefinitionText = selected(escaped);
/**
 * A name that `definitionText` selected. It is not SQL and can contain `\xFF` as
 * text, so its bytes are written as in the tree of `parseExact`.
 */
export const DefinitionName = selected(marked);

const escapes = /\\(?:x([89A-F][0-9A-F])|[^])/g;
/** Whether `sqlFrom` wrote a byte that is not UTF-8 in this SQL. */
export const hasBytes = (sql: string) =>
  [...sql.matchAll(escapes)].some(([, byte]) => byte);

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
  const used = new Set(sql);
  const bytes = new Map<string, string>();
  const characters = new Map<string, string>();
  let next = 0xe000;
  const stand = (byte: string) => {
    let character = characters.get(byte);
    if (!character) {
      do character = String.fromCodePoint(next++);
      while (used.has(character));
      characters.set(byte, character);
      bytes.set(character, marked(parseInt(byte, 16)));
    }
    return character;
  };
  const tree = yield* parseSql(
    sql.replace(escapes, (escape, byte?: string) =>
      byte ? stand(byte) : escape,
    ),
  );
  return mapText(tree, (text) =>
    text.replace(/[^]/gu, (c) => bytes.get(c) ?? c),
  ) as typeof tree;
});

/** Text from such a tree, already escaped for quotes, as SQL. */
export const unmarked = (text: string) =>
  text.replace(/[\uDC80-\uDCFF]/gu, (mark) =>
    escaped(mark.charCodeAt(0) - half),
  );

const typeRow = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ type: DefinitionText })]),
);
/**
 * The type of a column of a query. DESCRIBE cannot be part of a query, so only
 * text shows the types that it returns. Use this if one contains "\uFFFD". It
 * reads no rows. The arrays keep a type as it is, except for a LowCardinality
 * around it, and ClickHouse has none with such bytes.
 */
export const exactType = Effect.fn("SQL.exactType")(function* (
  db: Pick<DatabaseShape, "rows">,
  query: string,
  column: string,
) {
  const [{ type }] = yield* typeRow(
    yield* db.rows(
      `SELECT ${definitionText(`toTypeName(groupArray([${column}]))`)} AS type FROM (SELECT * FROM (${query}) LIMIT 0)`,
    ),
  );
  return type.replace(/^Array\(Array\(([^]*)\)\)$/, "$1");
});
