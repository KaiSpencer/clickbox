import { AnalysisEngine } from "@clickbox/core";
import { platform } from "@clickbox/core/platform";
import {
  diagnostic,
  type AnalysisDiagnostic,
} from "@clickbox/analyzer/diagnostics";
import {
  explain as plan,
  type Count,
  type Explanation,
  type Read,
} from "@clickbox/analyzer/explain";
import { joinProfile } from "@clickbox/analyzer/query";
import { refusal, stray } from "@clickbox/migrations/encoding";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { parseArgs } from "node:util";
import { InputError } from "./discovery.ts";
import { connectionMessage, range } from "./report.ts";
import { warning } from "./server-version.ts";

const usage =
  "Usage: clickbox explain [--params <json>] [--json] <query.sql>\n\nPlans one query on the server in CLICKBOX_URL and prints the parts and granules it would read. The query is not run.";

const number = (value: number) => value.toLocaleString("en-US");
const count = ({ selected, total }: Count, unit: string) =>
  `${number(selected)} of ${number(total)} ${unit}`;
const rows = (value: number | null | undefined) =>
  value === null || value === undefined
    ? ""
    : ` (${number(value)} ${value === 1 ? "row" : "rows"})`;

export function text(
  { server, tables, reads }: Explanation,
  host: string,
): string {
  const lines: string[] = [];
  const describe = (read: Read) => {
    const table = tables.find((t) => t.name === read.table);
    const name =
      read.projection === null
        ? read.table
        : (read.table ? read.table + " " : "") +
          "projection " +
          read.projection;
    if (!read.granules || !read.parts) {
      lines.push(
        name +
          ": ClickHouse gave no index information, for example because the filter is always false" +
          rows(table?.rows),
      );
      return;
    }
    lines.push(
      `${name}: ${count(read.granules, "granules")}, ${count(read.parts, "parts")}${rows(table?.rows)}`,
    );
    const useful = read.indexes.filter(
      (i) =>
        (i.condition !== undefined && i.condition !== "true") ||
        i.granules.selected < i.granules.total,
    );
    for (const i of useful)
      lines.push(
        `  ${i.type}${i.name ? " " + i.name : ""}: ${count(i.granules, "granules")}${i.condition ? ", " + i.condition : ""}`,
      );
    if (!useful.length) lines.push("  No index applies to this read");
  };
  for (const read of reads) describe(read);
  for (const table of tables)
    if (!reads.some((read) => read.table === table.name))
      lines.push(
        table.name +
          ": " +
          (!table.engine.endsWith("MergeTree")
            ? `a ${table.engine} table has no granules`
            : table.rows === 0
              ? "the table is empty"
              : reads.some((read) => read.table === null)
                ? "the plan does not name this table"
                : "no granules in the plan, for example because ClickHouse already knows the count") +
          rows(table.rows || null),
      );
  if (!lines.length) lines.push("The query reads no tables");
  lines.push(
    `On ${host}, database ${server.database}, ClickHouse ${server.version}`,
  );
  return lines.join("\n");
}

const parameters = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const samples = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const input = (message: string) => () => new InputError(message);

const run = Effect.fn("Explain.run")(function* (
  sql: string,
  json: string | undefined,
) {
  const values = yield* parameters(json ?? "{}").pipe(
    Effect.mapError(input("Expected --params to be a JSON object")),
  );
  const defaults = yield* samples(process.env.CLICKBOX_SAMPLES ?? "{}").pipe(
    Effect.mapError(
      input("Expected CLICKBOX_SAMPLES to be a JSON object of strings"),
    ),
  );
  const join = yield* Effect.try({
    try: joinProfile,
    catch: input("CLICKBOX_JOIN_USE_NULLS must be 0 or 1"),
  });
  const explanation = yield* Effect.gen(function* () {
    const engine = yield* AnalysisEngine;
    return yield* plan(sql, values).pipe(
      Effect.provideService(AnalysisEngine, { ...engine, samples: defaults }),
    );
  }).pipe(Effect.provide(AnalysisEngine.remote(join, "explain")));
  // The connection worked, so the URL is valid. Leave out its credentials.
  const { host } = new URL(process.env.CLICKBOX_URL!);
  return { host, explanation };
});

type Failure = AnalysisDiagnostic & { range?: ReturnType<typeof range> };
function failure(error: unknown, sql?: string): Failure {
  if (error instanceof InputError)
    return { code: "CB3001", message: error.message };
  const url = connectionMessage(error);
  if (url) return { code: "CB3002", message: url };
  const { span, ...rest } = diagnostic(error);
  return {
    ...rest,
    range: span && sql !== undefined ? range(sql, span) : undefined,
  };
}

export const explain = Effect.fn("Explain.command")(function* (args: string[]) {
  let json = args.includes("--json");
  let file: string | null = null,
    sql: string | undefined;
  const result = yield* Effect.gen(function* () {
    const { values, positionals } = yield* Effect.try({
      try: () =>
        parseArgs({
          args,
          allowPositionals: true,
          options: {
            params: { type: "string" },
            json: { type: "boolean" },
            help: { type: "boolean", short: "h" },
          },
        }),
      catch: input(usage),
    });
    json = !!values.json;
    if (values.help) return;
    const [path] = positionals;
    if (!path || positionals.length > 1)
      return yield* Effect.fail(new InputError(usage));
    file = path;
    if (!process.env.CLICKBOX_URL)
      return yield* Effect.fail(
        new InputError("Set CLICKBOX_URL to the server to plan the query on"),
      );
    const fs = yield* FileSystem.FileSystem;
    const bytes = yield* fs
      .readFile(path)
      .pipe(Effect.mapError(input("Cannot read SQL file")));
    const refused = refusal([stray(path, bytes)]);
    if (refused) return yield* Effect.fail(new InputError(refused.reason));
    sql = new TextDecoder().decode(bytes);
    return yield* run(sql, values.params);
  }).pipe(Effect.provide(platform), Effect.result);
  if (result._tag === "Failure") {
    const error = failure(result.failure, sql);
    const at = error.range
      ? `:${error.range.start.line}:${error.range.start.column}`
      : "";
    if (json) console.log(JSON.stringify({ version: 1, file, error }));
    else
      console.error(
        [file && file + at, "error", error.code, error.message]
          .filter(Boolean)
          .join(" "),
      );
    return error.code.startsWith("CB3") ? 2 : 1;
  }
  if (!result.success) {
    console.log(usage);
    return 0;
  }
  const { host, explanation } = result.success;
  const message = warning(explanation.server.version);
  if (message) console.error("Clickbox: " + message);
  const { server, ...rest } = explanation;
  console.log(
    json
      ? JSON.stringify({
          version: 1,
          file,
          server: { host, ...server },
          ...rest,
        })
      : text(explanation, host),
  );
  return 0;
});
