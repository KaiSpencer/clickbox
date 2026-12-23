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

const escapes = /\\(?:x([89A-Fa-f][0-9A-Fa-f])|[^])/g;
/** Whether this SQL writes a byte as `\xFF`, as `sqlFrom` does. */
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
    text
      .replace(/[^]/gu, (c) => bytes.get(c) ?? c)
      // SQL that a user wrote can have the bytes of a valid character here.
      .replace(marks, (found) =>
        sqlFrom(bytesOf(found).toString("hex"), marked),
      ),
  ) as typeof tree;
});

const marks = /[\uDC80-\uDCFF]+/gu;
/** The bytes of a name from `DefinitionName` or from such a tree. */
export const bytesOf = (name: string) =>
  Buffer.concat(
    [...name].map((c) =>
      /[\uDC80-\uDCFF]/u.test(c)
        ? Buffer.of(c.charCodeAt(0) - half)
        : Buffer.from(c),
    ),
  );
/** Text from such a tree, already escaped for quotes, as SQL. */
export const unmarked = (text: string) =>
  text.replace(marks, (found) => [...bytesOf(found)].map(escaped).join(""));
/** For JSON.stringify: shows such bytes in every string as SQL does. */
export const readable = (_: string, value: unknown) =>
  typeof value === "string" ? unmarked(value) : value;
/** The other way: a name that is written in SQL, without its quotes. */
export const markedName = (sql: string) =>
  sql.replace(escapes, (escape, byte?: string) =>
    byte ? marked(parseInt(byte, 16)) : escape,
  );
/**
 * Whether two names look the same where only text is shown. A server can write
 * one "\uFFFD" for several bytes.
 */
export const looksLike = (a: string, b: string) => {
  const [one, two] = [a, b].map((name) =>
    bytesOf(name)
      .toString()
      .replace(/\uFFFD+/g, "\uFFFD"),
  );
  return one === two;
};

const typeRow = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ type: DefinitionText })]),
);
const quotes = /'(?:[^'\\]|\\[^])*'|`(?:[^`\\]|\\[^])*`/g;
// Everything but the quoted text and what arrays remove: every LowCardinality,
// and a SimpleAggregateFunction around one.
const outline = (type: string) =>
  type
    .replace(quotes, "''")
    .replace(
      /LowCardinality\(|SimpleAggregateFunction\(\w+(\([^)]*\))?,|\)|\s/g,
      "",
    );
/**
 * The exact type of a column of a query, from the one that DESCRIBE shows.
 * DESCRIBE cannot be part of a query, so it shows bytes that are not UTF-8 as
 * "\uFFFD". A query for the name of the type shows them, but the arrays that keep
 * it from reading a constant remove every LowCardinality. So take only the
 * quoted text from there. It reads no rows. Gives nothing if the two types do
 * not fit together, as for another column.
 */
export const exactType = Effect.fn("SQL.exactType")(function* (
  db: Pick<DatabaseShape, "rows">,
  query: string,
  column: string,
  described: string,
) {
  const [{ type }] = yield* typeRow(
    yield* db.rows(
      `SELECT ${definitionText(`toTypeName(groupArray([${column}]))`)} AS type FROM (SELECT * FROM (${query}) LIMIT 0)`,
    ),
  );
  const found = type.replace(/^Array\(Array\(([^]*)\)\)$/, "$1");
  const texts = found.match(quotes) ?? [];
  const shown = described.match(quotes) ?? [];
  if (
    outline(found) !== outline(described) ||
    !shown.every((text, i) => looksLike(text, markedName(texts[i]!)))
  )
    return undefined;
  let next = 0;
  return described.replace(quotes, () => texts[next++]!);
});
