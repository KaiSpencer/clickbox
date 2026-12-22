import type { FileFormat } from "@clickbox/core";
import { readFileSync } from "node:fs";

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
    source: format ? file : readFileSync(file, "utf8"),
  };
}

export type Insert =
  | { readonly file: string; readonly format: FileFormat }
  | {
      readonly sql: string;
      /** Only for a SELECT that Clickbox splits. */
      readonly batch?: { readonly offset: number; readonly size: number };
    };
/** An INSERT, even after comments. */
const complete = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*INSERT\s/i;

/** The requests that load a fixture, in order. */
export function inserts({ table, source, format, rows }: Fixture): Insert[] {
  if (format) return [{ file: source, format }];
  if (complete.test(source)) return [{ sql: source }];
  const sql = "INSERT INTO " + table + " " + source;
  if (!source.includes("{size:UInt64}")) return [{ sql }];
  const batch = Math.ceil(rows / 5);
  const split: Insert[] = [];
  for (let offset = 0; offset < rows; offset += batch)
    split.push({
      sql,
      batch: { offset, size: Math.min(batch, rows - offset) },
    });
  return split;
}
