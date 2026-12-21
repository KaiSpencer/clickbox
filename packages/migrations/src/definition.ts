import { editorTokens, type EditorToken } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";

// Compare definitions as an engine renders them, token by token. Only
// spellings that mean the same in every supported version are equal.

const upper = (token: EditorToken | undefined) =>
  token?.word ? token.text.toUpperCase() : "";

// The settings of a CREATE TABLE, with each value's span including the comma
// that separates it from its neighbour.
function storageSettings(tokens: readonly EditorToken[]) {
  if (upper(tokens[0]) !== "CREATE" || upper(tokens[1]) !== "TABLE") return;
  let depth = 0;
  let engine = false;
  let start = -1;
  for (const [i, t] of tokens.entries()) {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (depth) continue;
    if (upper(t) === "ENGINE" && tokens[i + 1]?.text === "=") engine = true;
    if (engine && upper(t) === "SETTINGS") {
      start = i;
      break;
    }
  }
  if (start < 0) return;
  const entries: { name: string; value: string; from: number; to: number }[] =
    [];
  let i = start + 1;
  while (tokens[i]?.word && tokens[i + 1]?.text === "=") {
    const from = i;
    for (i += 2; i < tokens.length; i++) {
      const text = tokens[i]!.text;
      if (text === "(") depth++;
      if (text === ")") depth--;
      if (
        !depth &&
        (text === "," || text === ";" || upper(tokens[i]) === "COMMENT")
      )
        break;
    }
    entries.push({
      name: tokens[from]!.text,
      value: tokens
        .slice(from + 2, i)
        .map((t) => t.text)
        .join(" "),
      from,
      to: i,
    });
    if (tokens[i]?.text !== ",") break;
    i++;
  }
  return entries.length ? { start, end: i, entries } : undefined;
}

export const settingNames = Effect.fn("Definition.settingNames")(function* (
  sql: string,
) {
  return new Set(
    storageSettings(yield* editorTokens(sql))?.entries.map((e) => e.name),
  );
});

// Embedded chDB adds these to every MergeTree table. Servers do not, and their
// own defaults differ, so a live table with one of them set it on purpose.
const injected = new Map([
  ["auto_statistics_types", "''"],
  ["default_compression_codec", "'LZ4'"],
]);
export const withoutInjected = Effect.fn("Definition.withoutInjected")(
  function* (sql: string, declared: ReadonlySet<string> = new Set()) {
    const tokens = yield* editorTokens(sql);
    const settings = storageSettings(tokens);
    if (!settings) return sql;
    const kept = settings.entries.filter(
      (e) => declared.has(e.name) || injected.get(e.name) !== e.value,
    );
    if (kept.length === settings.entries.length) return sql;
    const bytes = Buffer.from(sql);
    const before = tokens[settings.start]!;
    const after = tokens[settings.end];
    const text = kept.map((e) =>
      bytes.toString("utf8", tokens[e.from]!.begin, tokens[e.to - 1]!.end),
    );
    const tail = after ? bytes.toString("utf8", after.begin) : "";
    return (
      bytes.toString("utf8", 0, before.begin).trimEnd() +
      (text.length ? " SETTINGS " + text.join(", ") : "") +
      (tail && tail !== ";" ? " " : "") +
      tail
    );
  },
);

// 26.12 writes the version of an aggregate state that older servers omit, as
// in AggregateFunction(1, uniq, UInt64). Two written versions must agree.
function sameTokens(a: readonly string[], b: readonly string[]) {
  const versioned = (list: readonly string[], i: number) =>
    /^\d+$/.test(list[i] ?? "") && list[i + 1] === ",";
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (
      a[i - 1] === "(" &&
      a[i - 2] === "AggregateFunction" &&
      versioned(a, i) !== versioned(b, j)
    ) {
      if (versioned(a, i)) i += 2;
      else j += 2;
    }
    if (a[i] !== b[j]) return false;
    i++;
    j++;
  }
  return true;
}
const words = (tokens: readonly EditorToken[]) => tokens.map((t) => t.text);

export const sameType = Effect.fn("Definition.sameType")(function* (
  a: string,
  b: string,
) {
  return (
    a === b ||
    sameTokens(words(yield* editorTokens(a)), words(yield* editorTokens(b)))
  );
});

export const sameDefinition = Effect.fn("Definition.same")(function* (
  a: string,
  b: string,
) {
  if (a === b) return true;
  const split = Effect.fn("Definition.split")(function* (sql: string) {
    const tokens = yield* editorTokens(sql);
    const settings = storageSettings(tokens);
    return {
      rest: words(
        settings
          ? [...tokens.slice(0, settings.start), ...tokens.slice(settings.end)]
          : tokens,
      ),
      settings: new Map(settings?.entries.map((e) => [e.name, e.value])),
    };
  });
  const left = yield* split(a);
  const right = yield* split(b);
  return (
    left.settings.size === right.settings.size &&
    [...left.settings].every(([k, v]) => right.settings.get(k) === v) &&
    sameTokens(left.rest, right.rest)
  );
});

// CREATE MATERIALIZED VIEW name TO target (columns) … AS SELECT …
export const viewParts = Effect.fn("Definition.viewParts")(function* (
  sql: string,
) {
  const tokens = yield* editorTokens(sql);
  if (
    ["CREATE", "MATERIALIZED", "VIEW"].some((w, i) => upper(tokens[i]) !== w) ||
    upper(tokens[4]) !== "TO"
  )
    return undefined;
  const bytes = Buffer.from(sql);
  let end = 6;
  const columns: { name: string; type: string }[] = [];
  if (tokens[6]?.text === "(") {
    let depth = 0;
    let name = 7;
    for (end = 6; end < tokens.length; end++) {
      const text = tokens[end]!.text;
      if (text === "(") depth++;
      if (text === ")") depth--;
      if (!depth || (depth === 1 && text === ",")) {
        const [first, type] = [tokens[name], tokens[name + 1]];
        if (!first || !type || end <= name + 1) return undefined;
        columns.push({
          name: first.text.replaceAll("`", ""),
          type: bytes.toString("utf8", type.begin, tokens[end - 1]!.end),
        });
        name = end + 1;
      }
      if (!depth) break;
    }
    end++;
  }
  const as = tokens.findIndex((t, i) => i >= end && upper(t) === "AS");
  const select = tokens[as + 1];
  if (as < 0 || !select) return undefined;
  const last = tokens.at(-1)!;
  return {
    columns,
    // Everything except the column list.
    rest: words([...tokens.slice(0, 6), ...tokens.slice(end)]),
    select: bytes.toString(
      "utf8",
      select.begin,
      last.text === ";" ? last.begin : last.end,
    ),
  };
});
export const sameViewQuery = (
  a: { rest: readonly string[] },
  b: { rest: readonly string[] },
) => sameTokens(a.rest, b.rest);
