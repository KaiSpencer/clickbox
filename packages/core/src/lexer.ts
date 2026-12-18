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
    return {
      kind: "insert",
      target: tokens[2]?.text ?? "",
      literalSeed: literalSeed(tokens),
    } as const;
  if (words[0] === "CREATE" && words[1] === "TABLE")
    return {
      kind: "create",
      target: tokens[words[2] === "IF" ? 5 : 2]?.text ?? "",
    } as const;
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
  if (
    values < 3 ||
    !/^INSERT INTO [a-z_]\w*(?: \( [a-z_]\w*(?: , [a-z_]\w*)* \))?$/i.test(
      header,
    )
  )
    return false;
  // Inline VALUES data is opaque to the upstream AST. Accept a sequence
  // of equal-width rows, consuming exactly one literal per field.
  let i = 0;
  function take(type: number | undefined) {
    if (type === undefined || data[i]?.type !== type) return false;
    i++;
    return true;
  }
  let width = header.includes("(") ? header.split(",").length : undefined;
  do {
    if (!take(TokenType.OpeningRoundBracket)) return false;
    let count = 0;
    do {
      count++;
      if (take(TokenType.Minus)) {
        if (!take(TokenType.Number)) return false;
      } else if (
        !take(TokenType.Number) &&
        !take(TokenType.StringLiteral) &&
        !take(TokenType.HereDoc)
      ) {
        if (
          !/^(null|true|false)$/i.test(data[i]?.text ?? "") ||
          !take(TokenType.BareWord)
        )
          return false;
      }
    } while (take(TokenType.Comma));
    width ??= count;
    if (count !== width || !take(TokenType.ClosingRoundBracket)) return false;
  } while (take(TokenType.Comma));
  return i === data.length;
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

// Only the outer projection defines the imported row. Skip CTEs, nested
// SELECTs and function arguments, keeping the original UTF-8 spans.
export type EditorToken = Effect.Success<
  ReturnType<typeof editorTokens>
>[number];
export function projection(tokens: readonly EditorToken[]) {
  let depth = 0,
    select: EditorToken | undefined;
  const fields = new Map<string, EditorToken>();
  let star: EditorToken | undefined;
  for (const [i, t] of tokens.entries()) {
    if (t.text === "(") {
      depth++;
      continue;
    }
    if (t.text === ")") {
      depth--;
      continue;
    }
    if (depth) continue;
    const word = t.text.toUpperCase();
    if (!select) {
      if (word === "SELECT") select = t;
      continue;
    }
    if (word === "FROM") break;
    if (t.text === "*") star = t;
    const next = tokens[i + 1]?.text.toUpperCase();
    if (t.word && (next === "," || next === "FROM")) fields.set(t.text, t);
  }
  return { select, fields, star };
}
