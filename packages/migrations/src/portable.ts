import { editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";

// ClickHouse Cloud stores every MergeTree table as SharedMergeTree with these
// server-chosen arguments. Any other Keeper path stays visible as drift.
const shared = /^Shared(\w*MergeTree)$/;
const keeper = ["'/clickhouse/tables/{uuid}/{shard}'", "'{replica}'"];

// system.tables qualifies the object, the TO target and the FROM source.
// Only remove local qualifiers in these positions. Leave literals untouched.
// Rename the engine column only when its DDL was normalised as well.
export const portable = Effect.fn("Adopt.portable")(function* (
  sql: string,
  database: string,
  engine = "",
) {
  const tokens = yield* editorTokens(sql);
  const bytes = Buffer.from(sql);
  let start = 0;
  let result = "";
  let local = engine;
  let depth = 0;
  let table = false;
  for (const [i, t] of tokens.entries()) {
    if (i === 1)
      table =
        tokens[0]!.text.toUpperCase() === "CREATE" &&
        t.word &&
        t.text.toUpperCase() === "TABLE";
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    // A table or database may itself be named engine. The clause has "=".
    if (
      table &&
      !depth &&
      t.word &&
      t.text.toUpperCase() === "ENGINE" &&
      tokens[i + 1]?.text === "="
    ) {
      // Only the first top-level ENGINE of CREATE TABLE is the table engine.
      table = false;
      const name = tokens[i + 2],
        args = tokens.slice(i + 3, i + 8);
      const logical = name?.word && shared.exec(name.text)?.[1];
      if (
        logical &&
        args[0]?.text === "(" &&
        args[1]?.text === keeper[0] &&
        args[2]?.text === "," &&
        args[3]?.text === keeper[1] &&
        (args[4]?.text === ")" || (args[4]?.text === "," && tokens[i + 8]))
      ) {
        // Keep the remaining arguments, as in `ReplacingMergeTree(ver)`.
        const rest = args[4]!.text === "," ? tokens[i + 8] : undefined;
        result +=
          bytes.toString("utf8", start, name.begin) +
          logical +
          (rest ? "(" : "");
        start = rest?.begin ?? args[4]!.end;
        if (engine === name.text) local = logical;
      }
      continue;
    }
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
  return { sql: result + bytes.toString("utf8", start) + ";", engine: local };
});
