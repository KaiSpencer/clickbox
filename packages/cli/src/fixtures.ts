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
      /** Only for a query that Clickbox splits. */
      readonly batch?: { readonly offset: number; readonly size: number };
    };

/** The requests that load a fixture, in order. */
export const inserts = Effect.fn("Fixture.inserts")(function* ({
  table,
  source,
  format,
  rows,
}: Fixture) {
  if (format) return [{ file: source, format }] satisfies Insert[];
  // Comments and strings can contain anything, so look only at real tokens.
  const tokens = (yield* editorTokens(source)).map((token) => token.text);
  // Rows can follow an INSERT as they are, and those are not SQL.
  if (tokens[0]?.toUpperCase() === "INSERT")
    return [{ sql: source }] satisfies Insert[];
  const sql = "INSERT INTO " + table + " " + source;
  const sized = tokens.some(
    (_, i) => tokens.slice(i, i + 5).join("") === "{size:UInt64}",
  );
  if (!sized) return [{ sql }] satisfies Insert[];
  const batch = Math.ceil(rows / 5);
  const split: Insert[] = [];
  for (let offset = 0; offset < rows; offset += batch)
    split.push({
      sql,
      batch: { offset, size: Math.min(batch, rows - offset) },
    });
  return split;
});
