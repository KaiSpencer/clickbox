import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { inspectInsert, inspectQuery } from "./query.ts";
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

const prepareInsert = (sql: string) =>
  Effect.try({
    try: () => inspectInsert(sql),
    catch: (cause) => new InvalidQuery({ cause }),
  });
const analyzeInsert = Effect.fn("Analyzer.insert")(function* (
  insert: NonNullable<ReturnType<typeof inspectInsert>>,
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
    if (field.type !== type)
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
export const analyze = Effect.fn("Analyzer.statement")(function* (sql: string) {
  const insert = yield* prepareInsert(sql);
  if (insert) return yield* analyzeInsert(insert);
  return yield* analyzeParsed(sql, yield* parseSql(sql));
});

// Parsing and the text sent for description must always come from the same document.
export const prepareDiagnostic = Effect.fn("Analyzer.diagnostic")(function* (
  sql: string,
) {
  const insert = yield* prepareInsert(sql);
  if (insert) return analyzeInsert(insert);
  return yield* parseSql(sql).pipe(
    Effect.map((tree) =>
      typeof tree === "object" &&
      "type" in tree &&
      tree.type === "SelectWithUnionQuery"
        ? analyzeParsed(sql, tree)
        : undefined,
    ),
  );
});

const analyzeParsed = Effect.fn("Analyzer.analyze")(function* (
  sql: string,
  tree: unknown,
) {
  const db = yield* AnalysisEngine;
  if (
    !Schema.is(Schema.Struct({ type: Schema.Literal("SelectWithUnionQuery") }))(
      tree,
    )
  )
    return yield* new SqlSyntaxError({
      message: "Expected a SELECT query or parameterized INSERT",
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
  return { params, row, insert: false };
});
