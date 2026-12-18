import { editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
// system.tables qualifies the object, the TO target and the FROM source.
// Only remove local qualifiers in these positions. Leave literals untouched.
export const portable = Effect.fn("Adopt.portable")(function* (
  sql: string,
  database: string,
) {
  const tokens = yield* editorTokens(sql);
  const bytes = Buffer.from(sql);
  let start = 0;
  let result = "";
  for (const [i, t] of tokens.entries()) {
    if (
      !t.word ||
      !["TABLE", "VIEW", "TO", "FROM"].includes(t.text.toUpperCase())
    )
      continue;
    const qualifier = tokens[i + 1],
      dot = tokens[i + 2];
    if (
      !qualifier ||
      dot?.text !== "." ||
      ![database, "`" + database + "`"].includes(qualifier.text)
    )
      continue;
    result += bytes.toString("utf8", start, qualifier.begin);
    start = dot.end;
  }
  return result + bytes.toString("utf8", start) + ";";
});
