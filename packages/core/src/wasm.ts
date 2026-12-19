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

// Only rewrite placeholders already admitted by the AST. Lexer byte ranges
// leave comments, string literals and quoted identifiers untouched.
export function replaceParameters(
  sql: string,
  replacements: ReadonlyMap<string, string>,
) {
  if (!replacements.size) return sql;
  const tokens = tokenizeSync(sql).filter((t) => isSignificant(t.type));
  const bytes = Buffer.from(sql);
  const seen = new Set<string>();
  let offset = 0,
    text = "";
  for (let i = 0; i < tokens.length; i++) {
    const start = tokens[i]!;
    if (start.text !== "{" || tokens[i + 2]?.text !== ":") continue;
    const key = tokens[i + 1]!.text;
    const replacement = replacements.get(key);
    if (!replacement) continue;
    while (i < tokens.length && tokens[i]!.text !== "}") i++;
    if (!tokens[i]) throw Error("Incomplete parameter " + key);
    text += bytes.toString("utf8", offset, start.begin) + replacement;
    offset = tokens[i]!.end;
    seen.add(key);
  }
  if (seen.size !== replacements.size)
    throw Error("Cannot locate typed parameter");
  return text + bytes.toString("utf8", offset);
}
