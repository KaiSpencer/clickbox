import {
  editorTokens,
  viewTarget,
  type EditorToken,
} from "@clickbox/core/lexer";
import { readDictionary } from "@clickbox/core/dictionary";
import { markedName, parseExact } from "@clickbox/core/exact";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { declaredSettings } from "./facts.ts";
import type { MigrationSteps } from "./source.ts";
import { creates, objectOf } from "./objects.ts";

// Compare definitions as an engine renders them, token by token. Only
// spellings that mean the same in every supported version are equal.

const upper = (token: EditorToken | undefined) =>
  token?.word ? token.text.toUpperCase() : "";
// A setting's name may be quoted. An empty string means it is not a name.
const settingName = (token: EditorToken | undefined) =>
  token?.word
    ? token.text
    : (/^(["`])(\w+)\1$/.exec(token?.text ?? "")?.[2] ?? "");

// Where the engine clauses end in a materialized view without a TO table, if
// this is one. Its columns and engine are those of a table with a hidden name.
function storageEnd(tokens: readonly EditorToken[]) {
  if (
    ["CREATE", "MATERIALIZED", "VIEW"].some((w, i) => upper(tokens[i]) !== w) ||
    tokens[4]?.text !== "("
  )
    return undefined;
  let depth = 0;
  // A key column can have the name of a clause, so look at what follows too.
  const end = tokens.findIndex((t, i) => {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (depth || i < 5) return false;
    const next = tokens[i + 1];
    const word = upper(t);
    return (
      (word === "AS" && /^(SELECT|WITH|\()$/i.test(next?.text ?? "")) ||
      (word === "COMMENT" && !!next?.text.startsWith("'")) ||
      (word === "DEFINER" && next?.text === "=") ||
      (word === "SQL" && upper(next) === "SECURITY")
    );
  });
  return end < 0 ? undefined : end;
}

// The settings of a table, also of the hidden one of a view, with each value's
// span including the comma that separates it from its neighbour.
export function storageSettings(all: readonly EditorToken[]) {
  const stop = storageEnd(all);
  const tokens = stop === undefined ? all : all.slice(0, stop);
  if (
    stop === undefined &&
    (upper(tokens[0]) !== "CREATE" || upper(tokens[1]) !== "TABLE")
  )
    return;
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

// Describe a definition for an exact comparison. The parser rounds integers
// beyond 2^53, so read the statement again with those as strings. The first
// reading tells a number from a string, and the second has all its digits.
export const exactly = Effect.fn("Definition.exactly")(function* (
  sql: string,
  describe: (ast: unknown) => string,
) {
  const bytes = Buffer.from(sql);
  let exact = "";
  let end = 0;
  for (const token of yield* editorTokens(sql))
    if (/^\d\w{15,}$/.test(token.text)) {
      exact += bytes.toString("utf8", end, token.begin) + `'${token.text}'`;
      end = token.end;
    }
  exact += bytes.toString("utf8", end);
  return JSON.stringify([
    describe(yield* parseExact(sql)),
    describe(yield* parseExact(exact)),
  ]);
});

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

// CREATE MATERIALIZED VIEW v TO t (a) AS SELECT id gets the columns (`a` UInt32)
// and the query SELECT id AS a. Since 26.8 the server also keeps (a) after the
// columns, where it adds nothing. If it has exactly their names, this returns
// the token after it.
function afterRepeatedNames(
  tokens: readonly EditorToken[],
  list: NonNullable<ReturnType<typeof columnList>>,
) {
  if (!list.names.length) return undefined;
  // Only the columns always have quotes. Leave those that a name needs.
  const plain = (name: string) => name.replace(/^`([a-z_]\w*)`$/i, "$1");
  const names = list.names.flatMap((name, i) => [i ? "," : "(", plain(name)]);
  const end = list.end + names.length + 1;
  const found = tokens.slice(list.end, end).map((t) => plain(t.text));
  return tokens[end] && found.join("\n") === [...names, ")"].join("\n")
    ? end
    : undefined;
}
function repeatedNames(tokens: readonly EditorToken[], sql: string) {
  const start = ["CREATE", "MATERIALIZED", "VIEW", undefined, "TO"];
  if (start.some((w, i) => w && upper(tokens[i]) !== w)) return undefined;
  const list = columnList(tokens, Buffer.from(sql), 6);
  const end = list && afterRepeatedNames(tokens, list);
  return end && { start: list.end, end };
}

export const sameDefinition = Effect.fn("Definition.same")(function* (
  a: string,
  b: string,
  rendering: Rendering,
) {
  if (a === b) return true;
  const split = Effect.fn("Definition.split")(function* (sql: string) {
    const all = yield* editorTokens(sql);
    const names = repeatedNames(all, sql);
    const tokens = names
      ? [...all.slice(0, names.start), ...all.slice(names.end)]
      : all;
    const settings = storageSettings(tokens);
    const rest = settings
      ? [...tokens.slice(0, settings.start), ...tokens.slice(settings.end)]
      : tokens;
    return {
      sql: names
        ? splice(sql, [all[names.start]!.begin, all[names.end]!.begin], "")
        : sql,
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
        (yield* sameShape(left.sql, right.sql))))
  );
});

// Undefined for a name that is written with escapes.
const userName = (user: string) =>
  /^["`]/.test(user) ? /^(["`])([^"`\\]+)\1$/.exec(user)?.[2] : user;
// ClickHouse writes backticks, and only around a name that needs them. A quoted
// CURRENT_USER is a name, and without quotes it is not.
export const writtenUser = (name: string) =>
  /^(?!CURRENT_USER$)[a-z_]\w*$/i.test(name) ? name : "`" + name + "`";

// The names and types in the parentheses at a token, the names as they are
// written, and the token after them.
function columnList(
  tokens: readonly EditorToken[],
  bytes: Buffer,
  open: number,
) {
  let end = open;
  const columns: { name: string; type: string }[] = [];
  const names: string[] = [];
  if (tokens[open]?.text === "(") {
    let depth = 0;
    let name = open + 1;
    for (; end < tokens.length; end++) {
      const text = tokens[end]!.text;
      if (/^[([{]$/.test(text)) depth++;
      if (/^[)\]}]$/.test(text)) depth--;
      // The list can end in a comma.
      if (!depth && end === name && columns.length) break;
      if (!depth || (depth === 1 && text === ",")) {
        const [first, type] = [tokens[name], tokens[name + 1]];
        if (!first || !type || end <= name + 1) return undefined;
        columns.push({
          name: markedName(first.text.replaceAll("`", "")),
          type: bytes.toString("utf8", type.begin, tokens[end - 1]!.end),
        });
        names.push(first.text);
        name = end + 1;
      }
      if (!depth) break;
    }
    end++;
  }
  return { columns, names, end };
}

/** Leaves it to the account that creates the view. The server writes its name. */
export const currentUser = "DEFINER = CURRENT_USER SQL SECURITY DEFINER";
/** Without a clause, ClickHouse checks the rights of whoever reads the view. */
export const invoker = "SQL SECURITY INVOKER";
// CREATE [OR REPLACE] VIEW [IF NOT EXISTS] name (columns) [DEFINER = …]
// [SQL SECURITY …] [COMMENT …] AS SELECT …
export const ordinaryParts = Effect.fn("Definition.ordinaryParts")(function* (
  sql: string,
) {
  const tokens = [...(yield* editorTokens(sql))];
  const at = (words: string, i: number) =>
    words.split(" ").every((word, j) => upper(tokens[i + j]) === word);
  if (at("OR REPLACE", 1)) tokens.splice(1, 2);
  if (at("IF NOT EXISTS", 2)) tokens.splice(2, 3);
  if (!at("CREATE VIEW", 0)) return undefined;
  // system.tables puts the database in front, and either name can be a word that
  // starts a clause.
  if (tokens[3]?.text === ".") tokens.splice(2, 2);
  if (tokens.at(-1)!.text === ";") tokens.pop();
  const bytes = Buffer.from(sql);
  const list = columnList(tokens, bytes, 3);
  if (!list || !tokens[list.end]) return undefined;
  const { as, definer, type, host, security, securityAt, clausesAt } =
    clausesBefore(tokens, list.end);
  const select = tokens[as + 1];
  if (!select) return undefined;
  const runs =
    !securityAt.length || type === "INVOKER"
      ? invoker
      : type === "NONE" || (type === "DEFINER" && !host)
        ? security
        : undefined;
  // The comment of a view can also follow its query.
  const commentAfterQuery =
    upper(tokens.at(-2)) === "COMMENT" && tokens.at(-1)!.text.startsWith("'");
  return {
    columns: list.columns,
    commentAfterQuery,
    definer,
    // What follows SQL SECURITY, or nothing.
    type,
    // Who runs the query, or undefined if the clause cannot be read.
    runs,
    // The same, or undefined if the view needs no clause for it.
    security: runs === invoker ? undefined : runs,
    securityAt,
    clausesAt,
    // Everything except the column list.
    rest: words([...tokens.slice(0, 3), ...tokens.slice(list.end)]),
    select: bytes.toString(
      "utf8",
      select.begin,
      tokens.at(commentAfterQuery ? -3 : -1)!.end,
    ),
  };
});

// A query without its own values for enable_global_with_statement.
export const withGlobalWith = Effect.fn("Definition.withGlobalWith")(function* (
  select: string,
) {
  const tokens = yield* editorTokens(select);
  const values: (readonly [number, number])[] = [];
  for (const [start, token] of tokens.entries()) {
    if (upper(token) !== "SETTINGS") continue;
    // SETTINGS a = 1, b = -1
    for (let i = start + 1; tokens[i + 1]?.text === "=";) {
      const signed = /^[-+]$/.test(tokens[i + 2]?.text ?? "");
      const value = tokens[signed ? i + 3 : i + 2];
      if (
        value &&
        /^[`"]?enable_global_with_statement[`"]?$/.test(tokens[i]!.text)
      )
        values.push([tokens[i + 2]!.begin, value.end]);
      i += signed ? 4 : 3;
      if (tokens[i]?.text !== ",") break;
      i++;
    }
  }
  return values.reduceRight((query, at) => splice(query, at, "1"), select);
});

// The same view, with the columns that ClickHouse infers from its query.
export const withoutColumns = Effect.fn("Definition.withoutColumns")(function* (
  sql: string,
) {
  const tokens = yield* editorTokens(sql);
  const bytes = Buffer.from(sql);
  const open = tokens.findIndex((t) => upper(t) === "VIEW") + 2;
  const list = columnList(tokens, bytes, open);
  if (!list?.columns.length) return sql;
  return splice(sql, [tokens[open]!.begin, tokens[list.end]!.begin], "");
});

// The clauses between the columns or the engine of a view and its query.
function clausesBefore(tokens: readonly EditorToken[], end: number) {
  // Read one clause after the other, because a user can have the name of one.
  let as = end;
  let user: string | undefined;
  let type = "";
  let empty = false;
  let host = false;
  let from: string | undefined = "%";
  const spans: (readonly [number, number])[] = [];
  while (as < tokens.length && upper(tokens[as]) !== "AS") {
    const start = as;
    const word = upper(tokens[as]);
    if (word === "DEFINER") {
      as += tokens[as + 1]?.text === "=" ? 2 : 1;
      user = tokens[as]?.text;
      host = tokens[as + 1]?.text === "@";
      from = host ? tokens[as + 2]?.text.replace(/^(["'`])(.*)\1$/, "$2") : "%";
      as += host ? 3 : 1;
    } else if (word === "SQL" && upper(tokens[as + 1]) === "SECURITY") {
      type = upper(tokens[as + 2]);
      as += 3;
    } else {
      if (word === "EMPTY") empty = true;
      as++;
      continue;
    }
    spans.push([start, as]);
  }
  const named = user !== undefined && !/^CURRENT_USER$/i.test(user);
  const name = named ? userName(user!) : undefined;
  // ClickHouse has a user a@host beside a, under this whole name.
  const definer = name === undefined || from === "%" ? name : name + "@" + from;
  return {
    as,
    empty,
    definer,
    type,
    host,
    // As ClickHouse writes it, if the statement decides who runs the query.
    // CURRENT_USER leaves that to the session.
    security:
      type === "NONE"
        ? "SQL SECURITY NONE"
        : definer !== undefined
          ? "DEFINER = " + writtenUser(definer) + " SQL SECURITY DEFINER"
          : undefined,
    // The clause as it is written, if it names a user with escapes in the name.
    // Somebody chose that one, so it is not the same as CURRENT_USER.
    unread:
      named && definer === undefined && type !== "NONE"
        ? spans
            .flatMap(([from, to]) => tokens.slice(from, to))
            .map((token) => token.text)
            .join(" ")
        : undefined,
    // In bytes, like clausesAt.
    securityAt: spans.map(
      ([from, to]) =>
        // A statement without its query can end here.
        [tokens[from]!.begin, tokens[to]?.begin ?? tokens.at(-1)!.end] as const,
    ),
    clausesAt: tokens[end]!.begin,
  };
}

// CREATE MATERIALIZED VIEW name (columns) ENGINE = … AS SELECT …, which keeps its
// rows in a table with a hidden name. Not for a view with REFRESH.
export const storedParts = Effect.fn("Definition.storedParts")(function* (
  sql: string,
) {
  const tokens = yield* editorTokens(sql);
  const end = storageEnd(tokens);
  if (end === undefined) return undefined;
  const { as, ...clauses } = clausesBefore(tokens, end);
  const select = tokens[as + 1];
  if (!select) return undefined;
  const last = tokens.at(-1)!;
  return {
    ...clauses,
    refresh: undefined,
    replaces: false,
    // The columns and the engine, in bytes.
    storageAt: [tokens[4]!.begin, tokens[end - 1]!.end] as const,
    select: Buffer.from(sql).toString(
      "utf8",
      select.begin,
      last.text === ";" ? last.begin : last.end,
    ),
  };
});
// ClickHouse does not change the definition of such a view when someone alters
// its hidden table. So take the columns and the engine from that table.
export const withStorage = Effect.fn("Definition.withStorage")(function* (
  view: string,
  table: string,
) {
  const parts = yield* storedParts(view);
  const tokens = [...(yield* editorTokens(table))];
  if (tokens.at(-1)?.text === ";") tokens.pop();
  if (upper(tokens.at(-2)) === "COMMENT" && tokens.at(-1)!.text.startsWith("'"))
    tokens.splice(-2);
  const open = tokens.find((t) => t.text === "(");
  if (!parts || !open) return view;
  return splice(
    view,
    parts.storageAt,
    Buffer.from(table).toString("utf8", open.begin, tokens.at(-1)!.end),
  );
});

// CREATE MATERIALIZED VIEW [IF NOT EXISTS] name [REFRESH …] TO target (columns) …
// AS SELECT …
export const viewParts = Effect.fn("Definition.viewParts")(function* (
  sql: string,
) {
  const tokens = [...(yield* editorTokens(sql))];
  if (["IF", "NOT", "EXISTS"].every((w, i) => upper(tokens[i + 3]) === w))
    tokens.splice(3, 3);
  if (["CREATE", "MATERIALIZED", "VIEW"].some((w, i) => upper(tokens[i]) !== w))
    return undefined;
  const refreshes = upper(tokens[4]) === "REFRESH";
  const to = refreshes ? viewTarget(tokens, 5) : 4;
  if (upper(tokens[to]) !== "TO") return undefined;
  const bytes = Buffer.from(sql);
  const open = to + 2;
  const list = columnList(tokens, bytes, open);
  if (!list) return undefined;
  const { columns, end } = list;
  if (!tokens[end]) return undefined;
  // A column can have the name DEFINER or AS.
  const { as, ...found } = clausesBefore(
    tokens,
    afterRepeatedNames(tokens, list) ?? end,
  );
  const select = tokens[as + 1];
  if (!select) return undefined;
  if (tokens.at(-1)!.text === ";") tokens.pop();
  // The comment of a view can also follow its query.
  const comment =
    upper(tokens.at(-2)) === "COMMENT" && tokens.at(-1)!.text.startsWith("'");
  const clauses = tokens.slice(end, as);
  return {
    ...found,
    destination: tokens[to + 1]!.text,
    columns,
    // REFRESH … before TO, as it is written.
    refresh: refreshes
      ? bytes.toString("utf8", tokens[4]!.begin, tokens[to - 1]!.end)
      : undefined,
    schedule: words(tokens.slice(4, to)).join(" "),
    // Without APPEND, every refresh replaces the TO table.
    replaces: refreshes && upper(tokens[to - 1]) !== "APPEND",
    // Where these are in the text, in bytes.
    refreshAt: [tokens[4]!.begin, tokens[to - 1]!.end] as const,
    asAt: tokens[as]!.begin,
    commentAfterQuery: comment,
    // Everything except the schedule, the column list and the query.
    head: words([
      ...tokens.slice(0, 4),
      ...tokens.slice(to, open),
      ...clauses,
      ...(comment ? tokens.slice(-2) : []),
    ]),
    // Everything except the column list.
    rest: words([...tokens.slice(0, open), ...tokens.slice(end)]),
    select: bytes.toString(
      "utf8",
      select.begin,
      tokens.at(comment ? -3 : -1)!.end,
    ),
  };
});
export const materializedParts = Effect.fn("Definition.materializedParts")(
  function* (sql: string) {
    return (yield* viewParts(sql)) ?? (yield* storedParts(sql));
  },
);
// The clauses that decide who runs the query of a view of any form.
export const securityOf = Effect.fn("Definition.securityOf")(function* (
  sql: string,
) {
  return (yield* materializedParts(sql)) ?? (yield* ordinaryParts(sql));
});
// viewParts finds the clauses by their words. If the parser finds others, a
// change based on them could run the query at once or as another user.
export const misreadView = Effect.fn("Definition.misreadView")(function* (
  sql: string,
  ast: unknown,
) {
  const parts = yield* materializedParts(sql);
  const parsed = ast as {
    readonly refresh_strategy?: { readonly append?: unknown };
    readonly is_create_empty?: unknown;
    readonly sql_security?: {
      readonly security_type?: unknown;
      readonly definer?: { readonly username?: { readonly name?: unknown } };
    };
  };
  const { security_type: type, definer } = parsed.sql_security ?? {};
  const user = definer?.username?.name;
  const none = type === "NONE";
  const same = parts
    ? // The user makes no difference with NONE.
      (none || parts.definer === user) &&
      (parts.security === "SQL SECURITY NONE") === none &&
      parts.empty === !!parsed.is_create_empty &&
      !!parts.refresh === !!parsed.refresh_strategy &&
      parts.replaces ===
        (!!parsed.refresh_strategy && !parsed.refresh_strategy.append)
    : false;
  // Without a schedule, only the security clause is ever rewritten. Clickbox
  // leaves one that it cannot read as it is, so earlier migrations still work.
  return same || (!parsed.refresh_strategy && !parts?.security)
    ? false
    : "Cannot read the clauses of this view. Write its DEFINER without escapes, and only names and types in its column list.";
});
export const splice = (
  sql: string,
  [begin, end]: readonly [number, number],
  text: string,
) => {
  const bytes = Buffer.from(sql);
  return bytes.toString("utf8", 0, begin) + text + bytes.toString("utf8", end);
};
// ClickHouse runs a new view with REFRESH at once, unless it is created EMPTY.
// It does not keep that word, so a definition that it returns never has it.
export const emptyView = Effect.fn("Definition.emptyView")(function* (
  sql: string,
) {
  const parts = yield* viewParts(sql);
  return !parts?.refresh || parts.empty
    ? sql
    : splice(sql, [parts.asAt, parts.asAt], "EMPTY ");
});
// The same view, adding its rows. ClickHouse refuses a second view that replaces
// a table, but not this one beside it.
export const appendingView = Effect.fn("Definition.appendingView")(function* (
  sql: string,
) {
  const parts = yield* viewParts(sql);
  if (!parts?.replaces) return sql;
  const [, end] = parts.refreshAt;
  return splice(sql, [end, end], " APPEND");
});
// The views that replace their TO table after these steps, each with that table.
// ClickHouse cannot change APPEND in place, and nothing renames such a table.
export function replacedBy(steps: MigrationSteps) {
  const tables = new Map<string, string>();
  for (const step of steps) {
    if (step.kind === "dropView") tables.delete(step.target);
    if (step.kind === "view" && step.replaces)
      tables.set(step.target, step.destination);
  }
  return tables;
}
// The same for the definitions in a snapshot.
export const replacedIn = Effect.fn("Definition.replacedIn")(function* (
  tables: readonly { name: string; engine: string; sql: string }[],
) {
  const found = new Map<string, string>();
  for (const { name, engine, sql } of tables) {
    const parts =
      objectOf(engine) === "materialized view" && (yield* viewParts(sql));
    if (parts && parts.replaces)
      found.set(name, parts.destination.replace(/^`(.*)`$/, "$1"));
  }
  return found;
});
// Puts another security clause, or none, in the place of the one there.
export const withSecurity = Effect.fn("Definition.withSecurity")(function* (
  sql: string,
  security: string,
) {
  const parts = yield* securityOf(sql);
  if (!parts) return sql;
  const at = parts.securityAt[0]?.[0] ?? parts.clausesAt;
  const rest = parts.securityAt.reduceRight(
    (text, span) => splice(text, span, ""),
    sql,
  );
  return security ? splice(rest, [at, at], security + " ") : rest;
});
// An ordinary view with the clause that a snapshot has: none for INVOKER, which
// is the same as no clause. One that cannot be read stays, so it never compares
// as equal.
export const plainInvoker = Effect.fn("Definition.plainInvoker")(function* (
  sql: string,
) {
  const parts = yield* ordinaryParts(sql);
  return parts?.runs && parts.securityAt.length
    ? yield* withSecurity(sql, parts.security ?? "")
    : sql;
});
// A view for a local replay. That has no other users, and it must not run the
// view when it creates it.
export const localView = Effect.fn("Definition.localView")(function* (
  sql: string,
) {
  const ordinary = yield* ordinaryParts(sql);
  if (ordinary) return ordinary.runs ? yield* withSecurity(sql, "") : sql;
  const fixed = (yield* securityOf(sql))?.security;
  return yield* emptyView(fixed ? yield* withSecurity(sql, "") : sql);
});
// A dictionary for a local analysis, which must never contact its source.
export const emptyDictionary = Effect.fn("Definition.emptyDictionary")(
  function* (sql: string) {
    const tokens = yield* editorTokens(sql);
    const read = readDictionary(tokens);
    if ("refused" in read) return sql;
    const [from, to] = read.source;
    return splice(
      sql,
      [tokens[from]!.begin, tokens[to - 1]!.end],
      "SOURCE(NULL())",
    );
  },
);
// The ordinary views whose last definition lists its columns.
export const declaredViews = Effect.fn("Definition.declaredViews")(function* (
  steps: MigrationSteps,
) {
  const found = new Set<string>();
  for (const step of steps) {
    if (step.kind !== "ordinaryView") continue;
    if ((yield* ordinaryParts(step.sql))?.columns.length)
      found.add(step.target);
    else found.delete(step.target);
  }
  return found;
});
// The ordinary views whose last definition says SQL SECURITY INVOKER. A snapshot
// does not show that, because it is the same as no clause.
export const invokerViews = Effect.fn("Definition.invokerViews")(function* (
  steps: MigrationSteps,
) {
  const found = new Set<string>();
  for (const step of steps) {
    if (step.kind !== "ordinaryView") continue;
    const parts = yield* ordinaryParts(step.sql);
    if (parts?.securityAt.length && parts.runs === invoker)
      found.add(step.target);
    else found.delete(step.target);
  }
  return found;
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

// Each view as its last CREATE, MODIFY QUERY or MODIFY REFRESH defines it.
// ClickHouse keeps the name and the TO table, and infers the columns from a new
// query. A view that no earlier step creates stays as it is.
export const definedViews = Effect.fn("Definition.definedViews")(function* <
  S extends MigrationSteps[number],
>(
  steps: S[],
  // The TO table of each view that exists before the first step.
  existing: ReadonlyMap<string, string> = new Map(),
) {
  if (
    !steps.some((s) => s.kind === "modifyQuery" || s.kind === "modifyRefresh")
  )
    return steps;
  const destinations = new Map(existing);
  const refreshed = new Map<string, string>();
  return yield* Effect.forEach(steps, (step) =>
    Effect.gen(function* () {
      const view: MigrationSteps[number] = step;
      if (creates(view, "materialized view")) {
        // The query of a view without a TO table cannot be changed.
        if (view.kind === "view")
          destinations.set(view.target, view.destination);
        else destinations.delete(step.target);
        if (view.kind === "view" && view.refresh)
          refreshed.set(step.target, step.sql);
        else refreshed.delete(step.target);
      }
      if (step.kind === "dropView") {
        destinations.delete(step.target);
        refreshed.delete(step.target);
      }
      if (step.kind === "renameTable")
        for (const [view, table] of destinations)
          if (table === step.target) destinations.set(view, step.to);
      const destination = destinations.get(step.target);
      if (
        (step.kind !== "modifyQuery" && step.kind !== "modifyRefresh") ||
        !destination
      )
        return step;
      const current = refreshed.get(step.target);
      const parts = current ? yield* viewParts(current) : undefined;
      const tokens = [...(yield* editorTokens(step.sql))];
      let sql: string;
      if (step.kind === "modifyRefresh") {
        if (!current || !parts) return step;
        if (tokens.at(-1)!.text === ";") tokens.pop();
        const clause = Buffer.from(step.sql).toString(
          "utf8",
          tokens[4]!.begin,
          tokens.at(-1)!.end,
        );
        sql = splice(current, parts.refreshAt, clause);
      } else {
        const query = Buffer.from(step.sql).toString("utf8", tokens[5]!.begin);
        const schedule = parts?.refresh ? parts.refresh + " " : "";
        sql = `CREATE MATERIALIZED VIEW ${step.target} ${schedule}TO ${destination} ${schedule && "EMPTY "}AS ${query}`;
      }
      if (parts) refreshed.set(step.target, sql);
      return {
        path: step.path,
        digest: step.digest,
        kind: "view" as const,
        target: step.target,
        destination,
        ...(parts ? { refresh: true as const } : {}),
        ...((yield* viewParts(sql))?.replaces
          ? { replaces: true as const }
          : {}),
        sql,
      };
    }),
  );
});
