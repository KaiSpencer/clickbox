import { Parser } from "@clickhouse/wasm-parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { lacksJsonArguments, parseJsonTypes } from "./json-types.ts";

export class SqlSyntaxError extends Schema.TaggedError<SqlSyntaxError>()(
  "SqlSyntaxError",
  {
    message: Schema.String,
    start: Schema.Number,
    length: Schema.Number,
  },
) {}

export const parseStatement = Effect.fn("SQL.parse")(function* (sql: string) {
  // Upstream memoizes initialization. Its byte offsets match the mapper protocol.
  yield* Effect.tryPromise(() => Parser.init()).pipe(
    Effect.withSpan("WASM.init"),
  );
  const result = yield* Effect.try(() => Parser.parse(sql));
  if (result.error) {
    const { begin = 0, end = begin + 1, message } = result.error;
    return yield* new SqlSyntaxError({
      message,
      start: begin,
      length: Math.max(0, end - begin),
    });
  }
  const tree =
    result.ast ??
    (lacksJsonArguments(result.ast_error)
      ? yield* parseJsonTypes(sql)
      : undefined);
  if (!tree)
    return yield* new SqlSyntaxError({
      message: result.ast_error ?? "Missing SQL syntax tree",
      start: 0,
      length: 0,
    });
  return { tree, highlights: result.highlights };
});

export const parseSql = (sql: string) =>
  parseStatement(sql).pipe(Effect.map((result) => result.tree));
