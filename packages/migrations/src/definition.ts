import { editorTokens, type EditorToken } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { declaredSettings } from "./facts.ts";
import type { MigrationSteps } from "./source.ts";

// Compare definitions as an engine renders them, token by token. Only
// spellings that mean the same in every supported version are equal.

const upper = (token: EditorToken | undefined) =>
  token?.word ? token.text.toUpperCase() : "";
// A setting's name may be quoted. An empty string means it is not a name.
const settingName = (token: EditorToken | undefined) =>
  token?.word
    ? token.text
    : (/^(["`])(\w+)\1$/.exec(token?.text ?? "")?.[2] ?? "");

// The settings of a CREATE TABLE, with each value's span including the comma
// that separates it from its neighbour.
export function storageSettings(tokens: readonly EditorToken[]) {
  if (upper(tokens[0]) !== "CREATE" || upper(tokens[1]) !== "TABLE") return;
  let depth = 0;
  // A setting may have no value, which means true.
  const ends = (t: EditorToken | undefined) =>
    !t || t.text === "," || t.text === ";" || upper(t) === "COMMENT";
  // A table or a key column may be named settings. The clause has "name =", or
  // a name on its own.
  const start = tokens.findIndex((t, i) => {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    return (
      !depth &&
      upper(t) === "SETTINGS" &&
      settingName(tokens[i + 1]) &&
      (tokens[i + 2]?.text === "=" ||
        (upper(tokens[i + 1]) !== "COMMENT" && ends(tokens[i + 2])))
    );
  });
  if (start < 0) return;
  const entries: { name: string; value: string; from: number; to: number }[] =
    [];
  let i = start + 1;
  while (
    settingName(tokens[i]) &&
    (tokens[i + 1]?.text === "=" || ends(tokens[i + 1]))
  ) {
    const from = i;
    const bare = ends(tokens[i + 1]);
    for (i += bare ? 1 : 2; i < tokens.length; i++) {
      const text = tokens[i]!.text;
      if (text === "(") depth++;
      if (text === ")") depth--;
      if (!depth && ends(tokens[i])) break;
    }
    entries.push({
      name: settingName(tokens[from]),
      value: bare
        ? "true"
        : tokens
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
  const names = new Set(
    storageSettings(yield* editorTokens(sql))?.entries.map((e) => e.name),
  );
  // People can write a name with escapes, which only the parser decodes.
  const ast = yield* Effect.option(parseSql(sql));
  if (ast._tag === "Some")
    for (const name of declaredSettings(ast.value)) names.add(name);
  return names;
});

// Embedded chDB adds these to every MergeTree table. Servers do not, and their
// own defaults differ, so a live table with one of them set it on purpose.
const injected = new Map([
  ["auto_statistics_types", "''"],
  ["default_compression_codec", "'LZ4'"],
]);
type Setting = { readonly name: string; readonly value: string };
export const withoutInjected = (
  sql: string,
  declared: ReadonlySet<string> = new Set(),
) =>
  keepSettings(
    sql,
    (e) => declared.has(e.name) || injected.get(e.name) !== e.value,
  );

// The value of each setting of a CREATE TABLE, and how the setting is written.
export const readSettings = Effect.fn("Definition.readSettings")(function* (
  sql: string,
) {
  const tokens = yield* editorTokens(sql);
  const bytes = Buffer.from(sql);
  return new Map(
    storageSettings(tokens)?.entries.map((e) => [
      e.name,
      {
        value: e.value,
        sql: bytes.toString(
          "utf8",
          tokens[e.from]!.begin,
          tokens[e.to - 1]!.end,
        ),
      },
    ]),
  );
});

// Servers keep settings in the order they were written. The order has no
// meaning, so write one order everywhere.
const rank = (e: Setting) => (e.name === "index_granularity" ? "" : e.name);
export const keepSettings = Effect.fn("Definition.keepSettings")(function* (
  sql: string,
  keep: (setting: Setting) => boolean = () => true,
) {
  const tokens = yield* editorTokens(sql);
  const settings = storageSettings(tokens);
  if (!settings) return sql;
  const bytes = Buffer.from(sql);
  const kept = settings.entries
    .filter(keep)
    .sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0))
    .map((e) =>
      bytes.toString("utf8", tokens[e.from]!.begin, tokens[e.to - 1]!.end),
    );
  const after = tokens[settings.end];
  const tail = after ? bytes.toString("utf8", after.begin) : "";
  return (
    bytes.toString("utf8", 0, tokens[settings.start]!.begin).trimEnd() +
    (kept.length ? " SETTINGS " + kept.join(", ") : "") +
    (tail && tail !== ";" ? " " : "") +
    tail
  );
});

// How two renderings may differ. Replay runs a newer ClickHouse than most
// servers. Where a migration names no version for an aggregate state, replay
// writes the version it chose and an older server writes none:
// AggregateFunction(1, uniq, T) and AggregateFunction(uniq, T).
// On 26.12 a missing version means version 0, which such a table also has
// after a server upgrade. If the migration names a version, compare exactly.
export type Rendering = {
  // Which side was replayed.
  readonly replayed: "first" | "second";
  readonly versions: "inferred" | "declared";
};
function sameTokens(
  a: readonly string[],
  b: readonly string[],
  { replayed, versions }: Rendering,
  withoutParentheses = false,
) {
  const [replay, live] = replayed === "first" ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  const skips = (text: string | undefined) =>
    withoutParentheses && (text === "(" || text === ")");
  while (i < replay.length || j < live.length) {
    if (skips(replay[i])) {
      i++;
      continue;
    }
    if (skips(live[j])) {
      j++;
      continue;
    }
    if (
      versions === "inferred" &&
      stateVersion(replay, i) &&
      !stateVersion(live, j)
    )
      i += 2;
    if (replay[i] !== live[j]) return false;
    i++;
    j++;
  }
  return true;
}
const stateVersion = (list: readonly string[], i: number) =>
  list[i - 2] === "AggregateFunction" &&
  list[i - 1] === "(" &&
  /^\d+$/.test(list[i] ?? "") &&
  list[i + 1] === ",";
// ClickHouse also accepts a quoted type name, so count any quoted name here. A
// false match only makes the comparison exact.
const declaresVersion = (list: readonly string[], i: number) =>
  /^([`"]|AggregateFunction$)/.test(list[i - 2] ?? "") &&
  list[i - 1] === "(" &&
  /^\d/.test(list[i] ?? "") &&
  list[i + 1] === ",";
export const namesStateVersion = Effect.fn("Definition.namesStateVersion")(
  function* (sql: string) {
    const list = words(yield* editorTokens(sql));
    return list.some((_, i) => declaresVersion(list, i));
  },
);
const words = (tokens: readonly EditorToken[]) => tokens.map((t) => t.text);

export const sameType = Effect.fn("Definition.sameType")(function* (
  a: string,
  b: string,
  rendering: Rendering,
) {
  return (
    a === b ||
    sameTokens(
      words(yield* editorTokens(a)),
      words(yield* editorTokens(b)),
      rendering,
    )
  );
});

// Servers before 26.8 drop parentheses that group nothing, so ORDER BY (id)
// comes back as ORDER BY id. The parser drops them too, and keeps the ones that
// matter as the shape of its tree. Everything else is compared as tokens,
// because the tree rounds large numbers. -(1) and -1 differ: they have different
// types, and every server keeps those parentheses.
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (!value || typeof value !== "object") return undefined;
  const node = value as Readonly<Record<string, unknown>>;
  // (a + 1 AS x) + x and (a + (1 AS x)) + x differ only in what x names.
  if (node.type === "Literal") return literalShape(node.value, node.alias);
  const list = (node.arguments as { children?: unknown[] } | undefined)
    ?.children;
  const args = Array.isArray(list) ? list.map(shape) : [];
  // The parser folds an array or tuple of literals into one literal.
  // Check the type too, because a column can also be called array.
  if (
    node.type === "Function" &&
    (node.name === "array" || node.name === "tuple")
  )
    return [node.name, args, node.alias];
  // The version of an aggregate state, which the tokens compare.
  if (
    node.type === "DataType" &&
    node.name === "AggregateFunction" &&
    Array.isArray(args[0]) &&
    args[0][0] === "number"
  )
    args.shift();
  return [
    node.type,
    args,
    ...Object.entries(node)
      .filter(([key]) => key !== "arguments")
      // The settings are compared by name.
      .filter(([, v]) => (v as { type?: unknown } | null)?.type !== "SetQuery")
      .map(([key, v]) => [key, v && typeof v === "object" ? shape(v) : v]),
  ];
}
function literalShape(value: unknown, alias?: unknown): unknown {
  const { field_type, value: inner } = value as {
    field_type?: unknown;
    value?: unknown;
  };
  if (Array.isArray(inner))
    return [
      String(field_type).toLowerCase(),
      inner.map((item) => literalShape(item)),
      alias,
    ];
  const number = /^(U?Int|Float|Decimal)/.test(String(field_type));
  return [number ? "number" : "other", [], alias];
}
const sameShape = Effect.fn("Definition.sameShape")(function* (
  a: string,
  b: string,
) {
  const trees = yield* Effect.option(Effect.all([parseSql(a), parseSql(b)]));
  if (trees._tag === "None") return false;
  const [left, right] = trees.value.map((tree) => JSON.stringify(shape(tree)));
  return left === right;
});

export const sameDefinition = Effect.fn("Definition.same")(function* (
  a: string,
  b: string,
  rendering: Rendering,
) {
  if (a === b) return true;
  const split = Effect.fn("Definition.split")(function* (sql: string) {
    const tokens = yield* editorTokens(sql);
    const settings = storageSettings(tokens);
    const rest = settings
      ? [...tokens.slice(0, settings.start), ...tokens.slice(settings.end)]
      : tokens;
    return {
      rest: words(rest),
      settings: new Map(settings?.entries.map((e) => [e.name, e.value])),
    };
  });
  const left = yield* split(a);
  const right = yield* split(b);
  return (
    left.settings.size === right.settings.size &&
    [...left.settings].every(([k, v]) => right.settings.get(k) === v) &&
    (sameTokens(left.rest, right.rest, rendering) ||
      (sameTokens(left.rest, right.rest, rendering, true) &&
        (yield* sameShape(a, b))))
  );
});

// CREATE MATERIALIZED VIEW [IF NOT EXISTS] name TO target (columns) … AS SELECT …
export const viewParts = Effect.fn("Definition.viewParts")(function* (
  sql: string,
) {
  const tokens = [...(yield* editorTokens(sql))];
  if (["IF", "NOT", "EXISTS"].every((w, i) => upper(tokens[i + 3]) === w))
    tokens.splice(3, 3);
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
  if (tokens.at(-1)!.text === ";") tokens.pop();
  // The comment of a view can also follow its query.
  const comment =
    upper(tokens.at(-2)) === "COMMENT" && tokens.at(-1)!.text.startsWith("'");
  return {
    destination: tokens[5]!.text,
    columns,
    commentAfterQuery: comment,
    // Everything except the column list and the query.
    head: words([
      ...tokens.slice(0, 6),
      ...tokens.slice(end, as),
      ...(comment ? tokens.slice(-2) : []),
    ]),
    // Everything except the column list.
    rest: words([...tokens.slice(0, 6), ...tokens.slice(end)]),
    select: bytes.toString(
      "utf8",
      select.begin,
      tokens.at(comment ? -3 : -1)!.end,
    ),
  };
});
type ViewQuery = { readonly rest: readonly string[]; readonly select: string };
export const sameViewQuery = Effect.fn("Definition.sameViewQuery")(function* (
  a: ViewQuery,
  b: ViewQuery,
  rendering: Rendering,
) {
  return (
    sameTokens(a.rest, b.rest, rendering) ||
    (sameTokens(a.rest, b.rest, rendering, true) &&
      (yield* sameShape(a.select, b.select)))
  );
});

// Each view as its last CREATE or MODIFY QUERY defines it. ClickHouse keeps the
// name and the TO table, and infers the columns from the new query. A view that
// no earlier step creates stays as it is.
export const definedViews = Effect.fn("Definition.definedViews")(function* <
  S extends MigrationSteps[number],
>(
  steps: S[],
  // The TO table of each view that exists before the first step.
  existing: ReadonlyMap<string, string> = new Map(),
) {
  if (!steps.some((s) => s.kind === "modifyQuery")) return steps;
  const destinations = new Map(existing);
  return yield* Effect.forEach(steps, (step) =>
    Effect.gen(function* () {
      if (step.kind === "view") destinations.set(step.target, step.destination);
      if (step.kind === "dropView") destinations.delete(step.target);
      if (step.kind === "renameTable")
        for (const [view, table] of destinations)
          if (table === step.target) destinations.set(view, step.to);
      const destination = destinations.get(step.target);
      if (step.kind !== "modifyQuery" || !destination) return step;
      const tokens = yield* editorTokens(step.sql);
      const query = Buffer.from(step.sql).toString("utf8", tokens[5]!.begin);
      return {
        path: step.path,
        digest: step.digest,
        kind: "view" as const,
        target: step.target,
        destination,
        sql: `CREATE MATERIALIZED VIEW ${step.target} TO ${destination} AS ${query}`,
      };
    }),
  );
});
