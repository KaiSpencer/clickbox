import type { FileFormat } from "@clickbox/core";
import { readText } from "@clickbox/core/data-file";
import { editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";

/** Rows for one table: a data file, or SQL that generates them. */
export type Fixture = {
  table: string;
  /** The path of a data file, or the text of an SQL file. */
  source: string;
  rows: number;
  format?: FileFormat;
};
const formats = new Map<string, FileFormat>([
  ["csv", "CSV"],
  ["jsonl", "JSONEachRow"],
  ["ndjson", "JSONEachRow"],
  ["parquet", "Parquet"],
]);
export const extensions = ["sql", ...formats.keys()];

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
    source: format ? file : readText(file),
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
       * Nothing if that is not plain to see.
       */
      readonly target?: readonly string[];
      /** Only for a query that Clickbox splits. */
      readonly batch?: { readonly offset: number; readonly size: number };
    };

// Otherwise a first row of text can count as a header and get lost.
const everyRow = {
  input_format_csv_detect_header: "0",
  input_format_tsv_detect_header: "0",
  input_format_custom_detect_header: "0",
};
const upper = (token?: string) => token?.toUpperCase() ?? "";

/** The position after the parenthesis that closes the one at `i`. */
function closing(tokens: readonly string[], i: number) {
  let depth = 0;
  do {
    if (tokens[i] === "(") depth++;
    if (tokens[i] === ")") depth--;
  } while (++i < tokens.length && depth);
  return i;
}

// Rows that follow the statement, and that its query reads.
const readsInput = (tokens: readonly string[]) =>
  tokens.some((token, i) => {
    if (!/^([`"]?)input\1$/.test(token) || tokens[i + 1] !== "(") return false;
    // An alias with columns: numbers(3) AS input (id), or without the AS
    if (/^(AS|\))$/i.test(tokens[i - 1] ?? "")) return false;
    // A query with columns: WITH input (id) AS (SELECT 1)
    const end = closing(tokens, i + 1);
    const after = tokens.slice(end, end + 3).join(" ");
    return !/^AS (MATERIALIZED )?\(/i.test(after);
  });

/** What an INSERT says before its rows or its query. */
function insertHead(tokens: readonly string[]) {
  let i = upper(tokens[1]) === "INTO" ? 2 : 1;
  if (upper(tokens[i]) === "TABLE") i++;
  const names: string[] = [];
  for (;;) {
    const [, quoted, plain] =
      /^(?:[`"]([^`"\\]+)[`"]|([a-zA-Z_]\w*))$/.exec(tokens[i] ?? "") ?? [];
    const name = quoted ?? plain;
    // Without a name that is easy to read, say nothing about this INSERT.
    if (!name) return {};
    names.push(name);
    if (tokens[++i] !== ".") break;
    i++;
  }
  // The columns, unless this is a query. A column can be called select.
  const query =
    /^(SELECT|WITH|\()$/i.test(tokens[i + 1] ?? "") &&
    !/^[,)]$/.test(tokens[i + 2] ?? "");
  if (tokens[i] === "(" && !query) i = closing(tokens, i);
  const next = upper(tokens[i]);
  // Otherwise a word such as FUNCTION was not the name.
  if (!/^(VALUES|FORMAT|SETTINGS|SELECT|WITH|FROM|\()$/.test(next)) return {};
  if (next === "SETTINGS")
    while (
      i < tokens.length &&
      !/^(VALUES|FORMAT|SELECT|WITH|\()$/.test(upper(tokens[i]))
    )
      i++;
  // Rows follow FORMAT, or a query reads them with input(). Any other query can
  // read files of its own, and those may have headers.
  const inline = upper(tokens[i]) === "FORMAT" || readsInput(tokens.slice(i));
  return { target: names, settings: inline ? everyRow : undefined };
}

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
  const tokens = (yield* editorTokens(source)).map((token) => token.text);
  // Rows can follow an INSERT as they are, and those are not SQL.
  if (tokens[0]?.toUpperCase() === "INSERT")
    return once({ sql: source, ...insertHead(tokens) });
  const sql = "INSERT INTO " + table + " " + source;
  const settings = readsInput(tokens) ? everyRow : undefined;
  // The rows after FORMAT are not SQL, so a size in them is only text.
  const rowsAt = settings
    ? tokens.findIndex(
        (token, i) =>
          upper(token) === "FORMAT" && /^[a-z]\w*$/i.test(tokens[i + 1] ?? ""),
      )
    : -1;
  const query = rowsAt < 0 ? tokens : tokens.slice(0, rowsAt);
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
