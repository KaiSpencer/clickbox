import {
  isError,
  isSignificant,
  tokenize,
  type Token,
  TokenType,
} from "@clickhouse/lexer";
import * as Effect from "effect/Effect";

// Use ClickHouse's lexer for statement boundaries, including heredocs and
// nested comments. Preserve the original bytes for checksums and execution.
export const classifyMigration = Effect.fn("SQL.classifyMigration")(function* (
  sql: string,
) {
  const tokens = (yield* Effect.tryPromise(() => tokenize(sql))).filter((t) =>
    isSignificant(t.type),
  );
  if (tokens.at(-1)?.type === TokenType.Semicolon) tokens.pop();
  if (tokens.some((t) => isError(t.type) || t.type === TokenType.Semicolon))
    return yield* Effect.fail("Expected one complete SQL statement");
  const words = tokens.map((t) =>
    t.type === TokenType.BareWord ? t.text.toUpperCase() : "",
  );
  if (
    words.includes("SETTINGS") ||
    words.includes("ASYNC") ||
    words.join(" ").includes("ON CLUSTER")
  )
    return yield* Effect.fail("Unsupported migration settings or cluster");
  if (words[0] === "INSERT" && words[1] === "INTO")
    return { kind: "insert", literalSeed: literalSeed(tokens) } as const;
  if (words[0] === "CREATE" && words[1] === "TABLE")
    return { kind: "create" } as const;
  return yield* Effect.fail("Only local CREATE TABLE and INSERT supported");
});

// The WASM AST API does not support inline INSERT data. Restrict automatic
// replay to a bare local target, optional column names and literal VALUES.
// ClickHouse validates row structure, arity, types and escaping.
function literalSeed(tokens: readonly Token[]) {
  const values = tokens.findIndex(
    (t) => t.type === TokenType.BareWord && t.text.toUpperCase() === "VALUES",
  );
  const header = tokens
    .slice(0, values)
    .map((t) => t.text)
    .join(" ");
  const data = tokens.slice(values + 1);
  return (
    values >= 3 &&
    /^INSERT INTO [a-z_]\w*(?: \( [a-z_]\w*(?: , [a-z_]\w*)* \))?$/i.test(
      header,
    ) &&
    data.length > 0 &&
    data.every(
      (t) =>
        t.type === TokenType.Number ||
        t.type === TokenType.StringLiteral ||
        t.type === TokenType.OpeningRoundBracket ||
        t.type === TokenType.ClosingRoundBracket ||
        t.type === TokenType.Comma ||
        t.type === TokenType.Minus ||
        (t.type === TokenType.BareWord && /^(null|true|false)$/i.test(t.text)),
    )
  );
}

// Preserve UTF-8 byte offsets for TypeScript's content mapper.
export const editorTokens = (sql: string) =>
  Effect.tryPromise(() => tokenize(sql)).pipe(
    Effect.map((tokens) =>
      tokens
        .filter((t) => isSignificant(t.type))
        .map((t) => ({
          text: t.text,
          begin: t.begin,
          end: t.end,
          word: t.type === TokenType.BareWord,
          number: t.type === TokenType.Number,
        })),
    ),
  );

// ClickHouse's formatter drops comments. Refuse edits that would lose them.
export const hasComments = (sql: string) =>
  Effect.tryPromise(() => tokenize(sql)).pipe(
    Effect.map((tokens) => tokens.some((t) => t.type === TokenType.Comment)),
  );
