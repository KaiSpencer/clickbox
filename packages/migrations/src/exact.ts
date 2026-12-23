import { parseSql } from "@clickbox/core/parser";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const character = (bytes: Uint8Array) => {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
};

/** Selects the bytes of a text in hex, or nothing if the text shows them. */
export const bytesOf = (text: string) =>
  `if(isValidUTF8(${text}), '', hex(${text}))`;

/**
 * SQL from its bytes. ClickHouse prints a byte that is not UTF-8 as it is, which
 * a string cannot hold. It can only be between quotes, where `\xFF` is the same.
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

// The parser's tree holds text too. These characters are for private use, so
// they stand for the bytes in it.
const marks = 0x10ff00;

/**
 * The tree of a definition that `sqlFrom` wrote, where bytes that are not UTF-8
 * still differ. Use it to compare definitions.
 */
export const parseExact = (sql: string) =>
  parseSql(
    sql.replace(/\\(?:x([89A-F][0-9A-F])|[^])/g, (escape, byte?: string) =>
      byte ? String.fromCodePoint(marks + parseInt(byte, 16)) : escape,
    ),
  );

/** Text from such a tree, already escaped for quotes, as SQL. */
export const unmarked = (text: string) =>
  text.replace(
    /[\u{10FF80}-\u{10FFFF}]/gu,
    (mark) => "\\x" + (mark.codePointAt(0)! - marks).toString(16).toUpperCase(),
  );
