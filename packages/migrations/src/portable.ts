import {
  editorTokens,
  viewTarget,
  type EditorToken,
} from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";

// ClickHouse Cloud stores every MergeTree table as SharedMergeTree with these
// server-chosen arguments. Replicated tables get the same ones by default, and
// keep their name. Any other Keeper path stays visible as drift.
const inKeeper = /^(?:Shared|(?=Replicated))(\w*MergeTree)$/;
const keeper = ["'/clickhouse/tables/{uuid}/{shard}'", "'{replica}'"];

// Words that end the list of tables after FROM.
const afterTables = new Set(
  "SELECT WHERE PREWHERE ON USING ARRAY GROUP ORDER HAVING QUALIFY WINDOW LIMIT OFFSET SETTINGS UNION INTERSECT EXCEPT FORMAT".split(
    " ",
  ),
);

// Where an argument of the engine is one name in parentheses. `from` is the
// first token after the name of the engine.
function bracketedNames(tokens: readonly EditorToken[], from: number) {
  const found: number[] = [];
  if (tokens[from]?.text !== "(") return found;
  let depth = 0;
  for (let i = from; i < tokens.length; i++) {
    const text = tokens[i]!.text;
    if (text === ")" && !--depth) break;
    if (text !== "(") continue;
    if (
      depth++ === 1 &&
      /^[(,]$/.test(tokens[i - 1]!.text) &&
      /^[\w`"]/.test(tokens[i + 1]?.text ?? "") &&
      tokens[i + 2]?.text === ")" &&
      /^[),]$/.test(tokens[i + 3]?.text ?? "")
    )
      found.push(i);
  }
  return found;
}

// system.tables qualifies the object, the TO target and every table read.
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
  const names = new Set([database, "`" + database + "`"]);
  const literal = "'" + database.replace(/[\\']/g, "\\$&") + ".";
  // IN (name.column) is a column if an alias or table shares the name.
  const ambiguous = tokens.some(
    (t, i) => names.has(t.text) && tokens[i + 1]?.text !== ".",
  );
  // The first token of the current column in CREATE TABLE.
  let column = 0;
  // The views after DEPENDS ON, which come before the TO of a view with REFRESH.
  const dependsOn = tokens.findIndex(
    (t, i) =>
      t.word &&
      t.text.toUpperCase() === "ON" &&
      tokens[i - 1]?.text.toUpperCase() === "DEPENDS",
  );
  const refreshes =
    tokens[2]?.text.toUpperCase() === "VIEW" &&
    dependsOn < viewTarget(tokens, 4);
  let depends = false;
  // Parenthesis depths whose FROM list is still open.
  const lists = new Set<number>();
  for (const [i, t] of tokens.entries()) {
    if (i === 1)
      table =
        tokens[0]!.text.toUpperCase() === "CREATE" &&
        t.word &&
        t.text.toUpperCase() === "TABLE";
    if (t.text === ")") lists.delete(depth--);
    if (t.text === "(") depth++;
    const word = t.word ? t.text.toUpperCase() : "";
    const previous = tokens[i - 1]?.word
      ? tokens[i - 1]!.text.toUpperCase()
      : "";
    if (refreshes && i === dependsOn) depends = true;
    // A view or its database can have these names too.
    else if (
      /^(SETTINGS|APPEND|TO)$/.test(word) &&
      !/^(ON|,|\.)$/i.test(tokens[i - 1]!.text) &&
      tokens[i + 1]?.text !== "."
    )
      depends = false;
    if (word === "FROM") lists.add(depth);
    else if (afterTables.has(word) && tokens[i - 1]?.text !== ".")
      lists.delete(depth);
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
      const logical = name?.word && inKeeper.exec(name.text)?.[1];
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
      // Servers before 26.8 write SummingMergeTree((n)) as SummingMergeTree(n),
      // which means the same. Around several names the parentheses matter.
      if (name?.word && name.text.endsWith("MergeTree"))
        for (const at of bracketedNames(tokens, i + 3)) {
          const [open, inner, close] = tokens.slice(at, at + 3);
          result +=
            bytes.toString("utf8", start, open!.begin) +
            bytes.toString("utf8", inner!.begin, inner!.end);
          start = close!.end;
        }
      continue;
    }
    if (table && depth === 1 && ["(", ","].includes(t.text)) column = i + 1;
    // ALTER TABLE stores a plain EPHEMERAL with the default that it stands for.
    if (
      table &&
      depth === 1 &&
      word === "EPHEMERAL" &&
      tokens[i + 1]?.text === "defaultValueOfTypeName" &&
      tokens[i + 4]?.text === ")" &&
      // The whole expression, not the start of a longer one.
      /^([,)]|COMMENT|CODEC|STATISTICS|TTL|SETTINGS)$/.test(
        tokens[i + 5]?.text ?? "",
      ) &&
      tokens[i + 3]!.text.slice(1, -1).replace(/\\(.)|\s/g, "$1") ===
        tokens
          .slice(column + 1, i)
          .map((part) => part.text)
          .join("")
          .replace(/\s/g, "")
    ) {
      result += bytes.toString("utf8", start, t.end);
      start = tokens[i + 4]!.end;
      continue;
    }
    // The database is part of the string in dictGet('name.countries', …).
    const named = tokens[i + 2];
    if (
      t.word &&
      /^dict(Get|Has|IsIn)/.test(t.text) &&
      tokens[i + 1]?.text === "(" &&
      named?.text.startsWith(literal)
    ) {
      result += bytes.toString("utf8", start, named.begin) + "'";
      start = named.begin + Buffer.byteLength(literal);
      continue;
    }
    // Older servers write IN (name.table), newer ones leave it unqualified.
    const set =
      !ambiguous &&
      (word === "IN" ||
        (t.text === "(" && previous === "IN" && tokens[i + 4]?.text === ")"));
    if (
      !set &&
      !["TABLE", "VIEW", "DICTIONARY", "TO", "FROM"].includes(word) &&
      !(word === "JOIN" && previous !== "ARRAY") &&
      !(t.text === "," && lists.has(depth)) &&
      !(depends && (i === dependsOn || t.text === ","))
    )
      continue;
    const qualifier = tokens[i + 1],
      dot = tokens[i + 2];
    if (!qualifier || dot?.text !== "." || !names.has(qualifier.text)) continue;
    result += bytes.toString("utf8", start, qualifier.begin);
    start = dot.end;
  }
  return { sql: result + bytes.toString("utf8", start) + ";", engine: local };
});
