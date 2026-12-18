// Keep this entry point independent of Effect for the Node preload.
export { Parser } from "@clickhouse/wasm-parser";

import {
  loadLexer,
  tokenizeSync,
  isSignificant,
  TokenType,
} from "@clickhouse/lexer";
await loadLexer();

export function withoutTerminator(sql: string) {
  if (!sql.includes(";")) return sql;
  const last = tokenizeSync(sql).findLast((t) => isSignificant(t.type));
  if (!last || last.type !== TokenType.Semicolon) return sql;
  const bytes = Buffer.from(sql);
  return (
    bytes.toString("utf8", 0, last.begin) + bytes.toString("utf8", last.end)
  );
}

// The parser does not expose inline VALUES data in its JSON AST.
export function insertTokens(sql: string) {
  const tokens = tokenizeSync(sql).filter((t) => isSignificant(t.type));
  if (tokens[0]?.text.toUpperCase() !== "INSERT") return;
  if (tokens.at(-1)?.type === TokenType.Semicolon) tokens.pop();
  return tokens.map((t) => t.text);
}
