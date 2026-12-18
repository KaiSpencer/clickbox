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
