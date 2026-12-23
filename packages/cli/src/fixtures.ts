import type { FileFormat } from "@clickbox/core";
import { readBytes } from "@clickbox/core/data-file";
import { editorTokens } from "@clickbox/core/lexer";
import { readInsert } from "@clickbox/core/parser";
import { refusal, stray } from "@clickbox/migrations/encoding";
import * as Effect from "effect/Effect";

/** Rows for one table: a data file, or SQL that generates them. */
export type Fixture = {
  table: string;
  /** The path of a data file, or the text of an SQL file. */
  source: string;
  rows: number;
  format?: FileFormat;
  /** The path of the file that `source` came from. */
  file?: string;
};
const formats = new Map<string, FileFormat>([
  ["csv", "CSV"],
  ["jsonl", "JSONEachRow"],
  ["ndjson", "JSONEachRow"],
  ["parquet", "Parquet"],
]);
export const extensions = ["sql", ...formats.keys()];

/** An SQL file that a query or sample data comes from. */
export function sqlText(name: string, bytes: Buffer) {
  const refused = refusal([stray(name, bytes)]);
  if (refused) throw refused;
  return bytes.toString("utf8");
}

export function fixtureFile(
  table: string,
  file: string,
  rows: number,
): Fixture {
  const format = Array.from(formats).find(([ext]) =>
    file.endsWith("." + ext),
  )?.[1];
  return {
    table,
    rows,
    format,
    file,
    source: format ? file : sqlText(file, readBytes(file)),
  };
}

export type Insert =
  | { readonly file: string; readonly format: FileFormat }
  | {
      readonly sql: string;
      /** Settings for this request only. */
      readonly settings?: Record<string, string>;
      /**
       * The table that a whole INSERT names, after its database if it has one.
       * Nothing for a function or a parameter.
       */
      readonly target?: readonly string[];
      /** Only for a query that Clickbox splits. */
      readonly batch?: { readonly offset: number; readonly size: number };
    };

// Every format that can look for a header. Those with names always have one.
const detects = {
  csv: /^csv$/i,
  tsv: /^((tsv|tabseparated)(raw)?|raw)$/i,
  custom: /^customseparated(ignorespaces)?$/i,
};
// Otherwise a first row of text can count as a header and get lost. A query can
// also read data in other formats, which may have headers, so change only this
// format.
const everyRow = (format: string) => {
  const found = Object.entries(detects).find(([, name]) => name.test(format));
  return found && { [`input_format_${found[0]}_detect_header`]: "0" };
};

const once = (insert: Insert): Insert[] => [insert];

/** The requests that load a fixture, in order. */
export const inserts = Effect.fn("Fixture.inserts")(function* ({
  table,
  source,
  format,
  rows,
}: Fixture) {
  if (format) return once({ file: source, format });
  // Comments and strings can contain anything, so look only at real tokens.
  const texts = (sql: string) =>
    editorTokens(sql).pipe(Effect.map((all) => all.map((token) => token.text)));
  const tokens = yield* texts(source);
  const read = yield* readInsert(source);
  const whole = read.insert || tokens[0]?.toUpperCase() === "INSERT";
  const sql = whole ? source : "INSERT INTO " + table + " " + source;
  // Rows can follow either one, for a query that reads them with input(). Any
  // other query can read files of its own, and those may have headers.
  const {
    target,
    beforeRows,
    format: inline,
  } = whole ? read : yield* readInsert(sql);
  const settings = inline === undefined ? undefined : everyRow(inline);
  if (whole) return once({ sql, settings, target });
  const query = beforeRows === undefined ? tokens : yield* texts(beforeRows);
  const sized = query.some(
    (_, i) => query.slice(i, i + 5).join("") === "{size:UInt64}",
  );
  if (!sized) return once({ sql, settings });
  const batch = Math.ceil(rows / 5);
  const split: Insert[] = [];
  for (let offset = 0; offset < rows; offset += batch)
    split.push({
      sql,
      settings,
      batch: { offset, size: Math.min(batch, rows - offset) },
    });
  return split;
});
