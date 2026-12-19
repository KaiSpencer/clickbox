import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { inspectQuery } from "./query.ts";
import {
  definition,
  descriptionRequest,
  supported,
  validNames,
} from "clickbox/sql";

export class InvalidQuery extends Schema.TaggedError<InvalidQuery>()(
  "InvalidQuery",
  { cause: Schema.Unknown },
) {}
const decodeDescription = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String.check(
        Schema.makeFilter(
          (type) => supported(type) || "Unsupported ClickHouse type: " + type,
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
  for (const { column, type } of insert.bindings) {
    const field = fields.find((f) => f.name === column);
    const target = insert.table + "." + column;
    if (!field)
      return yield* new InvalidQuery({
        cause: "Unknown INSERT column " + target,
      });
    if (field.default_type && field.default_type !== "DEFAULT")
      return yield* new InvalidQuery({
        cause: "Cannot insert into " + field.default_type + " column " + target,
      });
    if (
      !supported(field.type) ||
      definition(field.type).sql !== definition(type).sql
    )
      return yield* new InvalidQuery({
        cause: target + " expects " + field.type + ", got " + type,
      });
  }
  return {
    params: insert.params,
    row: {} as Record<string, string>,
    insert: true,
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
      message: "Expected a SELECT query or parameterized INSERT",
      start: 0,
      length: 0,
    });
  const statement = yield* Effect.try({
    try: () => inspectQuery(sql, tree),
    catch: (cause) => new InvalidQuery({ cause }),
  });
  if (statement.bindings) return yield* analyzeInsert(statement);
  const { text, params } = statement;
  const request = descriptionRequest(text, params);
  const rows = yield* db.rows(
    request.query,
    request.query_params,
    request.http,
  );
  const fields = yield* decodeDescription(rows);
  const row = Object.fromEntries(fields.map(({ name, type }) => [name, type]));
  return { params, row, insert: false };
});
