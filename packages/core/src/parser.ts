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

/**
 * The same SQL with every keyword in capitals. Names and values stay. `rows` is
 * where the rows after VALUES start, in bytes. Only literals can follow there.
 */
export const upperKeywords = Effect.fn("SQL.upperKeywords")(function* (
  sql: string,
) {
  yield* Effect.tryPromise(() => Parser.init());
  const { ast_error, highlights = [] } = yield* Effect.try(() =>
    Parser.parse(sql),
  );
  const bytes = Buffer.from(sql);
  for (const { type, begin, end } of highlights)
    if (type === "keyword")
      for (let i = begin; i < end; i++)
        if (bytes[i]! >= 97 && bytes[i]! <= 122) bytes[i]! -= 32;
  const last = highlights.at(-1);
  const rows =
    ast_error?.startsWith("INSERT with inline data") && last?.type === "keyword"
      ? last.end
      : Infinity;
  return { sql: bytes.toString(), rows };
});

const insertInto = Schema.is(
  Schema.Struct({
    database: Schema.optional(Schema.Struct({ name: Schema.NonEmptyString })),
    table: Schema.Struct({ name: Schema.NonEmptyString }),
  }),
);

const withFormat = Schema.is(
  Schema.Struct({ format_ast: Schema.Struct({ name: Schema.String }) }),
);

/**
 * What ClickHouse reads in an INSERT. Only its parser knows where the rows
 * start and how a name is spelled. This uses the tokens that it marks, because
 * it gives no tree if rows follow, or for a number such as 1e20.
 */
export const readInsert = Effect.fn("SQL.readInsert")(function* (sql: string) {
  yield* Effect.tryPromise(() => Parser.init());
  const { ast_error, highlights = [] } = yield* Effect.try(() =>
    Parser.parse(sql),
  );
  const bytes = Buffer.from(sql);
  const text = (begin?: number, end?: number) =>
    bytes.toString("utf8", begin, end);
  const isWord = (
    mark: (typeof highlights)[number] | undefined,
    word: RegExp,
  ) => mark?.type === "keyword" && word.test(text(mark.begin, mark.end));

  // It can follow a WITH.
  const start = highlights.findIndex((mark) => isWord(mark, /^INSERT\b/i));
  const at = start + (isWord(highlights[start + 1], /^TABLE$/i) ? 2 : 1);
  const [first, second] = highlights.slice(at, at + 2);
  // An error further on in the SQL does not make the table uncertain.
  let target: string[] | undefined;
  // A function or a parameter has another type.
  if (start >= 0 && first?.type === "identifier")
    // What follows can be the table, or a parameter for it, or something else.
    for (const { end } of second ? [second, first] : [first]) {
      const tree = yield* parseSql(
        text(highlights[start]!.begin, end) + " VALUES",
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (!tree) continue;
      if (insertInto(tree))
        target = [
          ...(tree.database ? [tree.database.name] : []),
          tree.table.name,
        ];
      break;
    }

  // The last token is the name of the format, or the word VALUES.
  const last = highlights.at(-1);
  const end =
    ast_error?.startsWith("INSERT with inline data") &&
    last?.type === "identifier"
      ? last.end
      : undefined;
  // This decodes the name of the format too.
  const named =
    end === undefined
      ? undefined
      : yield* parseSql("SELECT 1 FORMAT " + text(last?.begin, end));
  return {
    /** Whether this is an INSERT and not only a query. */
    insert: start >= 0,
    /** The table, after its database if the statement names one. */
    target,
    /** The SQL before rows in a format. */
    beforeRows: end === undefined ? undefined : text(0, end),
    /** The format of those rows. */
    format: withFormat(named) ? named.format_ast.name : undefined,
  };
});
