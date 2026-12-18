import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine } from "@clickbox/core";
import { Effect, Schema } from "effect";
import { inspectQuery } from "./query.ts";
import { descriptionRequest, supported, validNames } from "clickbox/sql";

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

export const analyze = Effect.fn("Analyzer.analyze")(function* (sql: string) {
  const db = yield* AnalysisEngine;
  const tree = yield* parseSql(sql);
  if (
    !Schema.is(Schema.Struct({ type: Schema.Literal("SelectWithUnionQuery") }))(
      tree,
    )
  )
    return yield* new SqlSyntaxError({
      message: "Expected a SELECT query",
      start: 0,
      length: 0,
    });
  const { params, text } = yield* Effect.try({
    try: () => inspectQuery(sql, tree),
    catch: (cause) => new InvalidQuery({ cause }),
  });
  const request = descriptionRequest(text, params);
  const rows = yield* db.rows(request.query, request.query_params);
  const fields = yield* decodeDescription(rows);
  const row = Object.fromEntries(fields.map(({ name, type }) => [name, type]));
  return { params, row };
});
