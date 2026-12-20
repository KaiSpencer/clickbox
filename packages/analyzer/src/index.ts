import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { inspectQuery } from "./query.ts";
import {
  definition,
  insertFields,
  descriptionRequest,
  supportsResult,
  validNames,
} from "clickbox/sql";

export class InvalidQuery extends Schema.TaggedError<InvalidQuery>()(
  "InvalidQuery",
  {
    cause: Schema.Unknown,
    mismatch: Schema.optional(
      Schema.Struct({
        column: Schema.String,
        declared: Schema.String,
        expected: Schema.String,
      }),
    ),
  },
) {}
const decodeDescription = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String.check(
        Schema.makeFilter(
          (type) =>
            supportsResult(type) || "Unsupported ClickHouse type: " + type,
        ),
      ),
    }),
  ).check(
    Schema.makeFilter(
      (fields) =>
        validNames(fields.map((f) => f.name)) ||
        "Invalid or duplicate result columns",
    ),
  ),
);

const analyzeInsert = Effect.fn("Analyzer.insert")(function* (
  insert: Extract<ReturnType<typeof inspectQuery>, { table: string }>,
) {
  const db = yield* AnalysisEngine;
  const rows = yield* db.rows("DESCRIBE TABLE `" + insert.table + "`", {});
  const fields = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.String,
        default_type: Schema.String,
      }),
    ),
  )(rows);
  const row = yield* Effect.try({
    try: () => insertFields(insert.table, insert.columns, fields),
    catch: (cause) =>
      new InvalidQuery({
        cause: cause instanceof Error ? cause.message : cause,
      }),
  });
  for (const { column, type } of insert.bindings ?? []) {
    const expected = row[column]!;
    if (definition(expected).sql !== definition(type).sql)
      return yield* new InvalidQuery({
        mismatch: {
          column: insert.table + "." + column,
          declared: type,
          expected,
        },
        cause:
          insert.table +
          "." +
          column +
          " expects " +
          expected +
          ", got " +
          type,
      });
  }
  return {
    params: insert.params,
    row: insert.kind === "insert" ? row : {},
    kind: insert.kind,
  };
});
const isImport = Schema.is(
  Schema.Struct({
    type: Schema.Literals(["SelectWithUnionQuery", "InsertQuery"]),
  }),
);

export const analyze = (sql: string) =>
  parseSql(sql).pipe(Effect.flatMap((tree) => analyzeParsed(sql, tree)));

// Other statements only need syntax diagnostics in the editor.
export const prepareDiagnostic = (sql: string) =>
  parseSql(sql).pipe(
    Effect.map((tree) =>
      isImport(tree) ? analyzeParsed(sql, tree) : undefined,
    ),
  );

const analyzeParsed = Effect.fn("Analyzer.analyze")(function* (
  sql: string,
  tree: unknown,
) {
  const db = yield* AnalysisEngine;
  if (!isImport(tree))
    return yield* new SqlSyntaxError({
      message: "Expected a SELECT query or typed INSERT",
      start: 0,
      length: 0,
    });
  const statement = yield* Effect.try({
    try: () => inspectQuery(sql, tree, db.disabledFunctions),
    catch: (cause) => new InvalidQuery({ cause }),
  });
  if (statement.kind !== "query") return yield* analyzeInsert(statement);
  const { text, params } = statement;
  const samples = db.samples ?? {};
  for (const [key, type] of Object.entries(params)) {
    if (
      type === "Identifier" &&
      (!Object.hasOwn(samples, key) || !definition(type).accepts(samples[key]))
    )
      return yield* new InvalidQuery({
        cause:
          "Column Identifier requires a representative name in CLICKBOX_SAMPLES for " +
          key,
      });
  }
  const request = descriptionRequest(text, params, samples);
  const rows = yield* db.rows(
    request.query,
    request.query_params,
    request.http,
  );
  const fields = yield* decodeDescription(rows);
  const row = Object.fromEntries(fields.map(({ name, type }) => [name, type]));
  return { params, row, kind: "query" as const, dynamic: statement.dynamic };
});
