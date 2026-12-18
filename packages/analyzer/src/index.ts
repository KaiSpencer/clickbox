import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { inspectQuery } from "./query.ts";
import { supported, validNames } from "clickbox/sql";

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

export const analyze = (sql: string) =>
  parseSql(sql).pipe(Effect.flatMap((tree) => analyzeParsed(sql, tree)));

// Parsing and the text sent for description must always come from the same document.
export const prepareDiagnostic = (sql: string) =>
  parseSql(sql).pipe(
    Effect.map((tree) =>
      typeof tree === "object" &&
      "type" in tree &&
      tree.type === "SelectWithUnionQuery"
        ? analyzeParsed(sql, tree)
        : undefined,
    ),
  );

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
      message: "Expected a SELECT query",
      start: 0,
      length: 0,
    });
  const { params, text } = yield* Effect.try({
    try: () => inspectQuery(sql, tree),
    catch: (cause) => new InvalidQuery({ cause }),
  });
  // Only the restricted SELECT grammar permits dummy parameter values.
  const bindings = Object.fromEntries(
    Object.entries(params).map(([key, type]) => [
      key,
      type === "String" ? "" : "0",
    ]),
  );
  const rows = yield* db.rows("DESCRIBE TABLE (\n" + text + "\n)", bindings);
  const fields = yield* decodeDescription(rows);
  const row = Object.fromEntries(fields.map(({ name, type }) => [name, type]));
  return { params, row };
});
