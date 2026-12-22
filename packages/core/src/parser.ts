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

const isInsert = Schema.is(
  Schema.Struct({ type: Schema.Literal("InsertQuery") }),
);
const insertInto = Schema.is(
  Schema.Struct({
    database: Schema.optional(Schema.Struct({ name: Schema.NonEmptyString })),
    // A parameter has no name here, and a function is not a table.
    table: Schema.Struct({ name: Schema.NonEmptyString }),
  }),
);

/**
 * What ClickHouse reads in an INSERT. Only its parser knows where the rows
 * start and how a name is spelled. Nothing if it cannot parse the statement.
 */
export const readInsert = Effect.fn("SQL.readInsert")(function* (sql: string) {
  yield* Effect.tryPromise(() => Parser.init());
  const { ast_error, highlights } = yield* Effect.try(() => Parser.parse(sql));
  // There is no tree if rows follow, but the tokens before them are marked.
  const last = ast_error?.startsWith("INSERT with inline data")
    ? highlights?.at(-1)
    : undefined;
  const head = last && Buffer.from(sql).toString("utf8", 0, last.end);
  const tree = yield* parseSql(head ?? sql).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return {
    /** An INSERT can also start with WITH. */
    insert: !!last || isInsert(tree),
    /** The table, after its database if the statement names one. */
    target: insertInto(tree)
      ? [...(tree.database ? [tree.database.name] : []), tree.table.name]
      : undefined,
    /** The SQL before rows in a format. VALUES is a keyword and no format. */
    beforeRows: last?.type === "keyword" ? undefined : head,
  };
});
