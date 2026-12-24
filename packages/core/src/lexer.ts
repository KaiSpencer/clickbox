import {
  isError,
  isSignificant,
  tokenize,
  type Token,
  TokenType,
} from "@clickhouse/lexer";
import * as Effect from "effect/Effect";
import { hidesSource, readDictionary } from "./dictionary.ts";

// Token offsets are UTF-8 bytes. Keep single-statement files byte-identical
// to the POC, including trailing comments and their terminator.
export const migrationStatements = Effect.fn("SQL.migrationStatements")(
  function* (sql: string) {
    const tokens = yield* Effect.tryPromise(() => tokenize(sql));
    const bytes = Buffer.from(sql);
    const parts: string[] = [];
    let start = 0;
    let content = false;
    for (const token of tokens) {
      if (isError(token.type)) return yield* Effect.fail("Invalid SQL token");
      if (!isSignificant(token.type)) continue;
      if (token.type !== TokenType.Semicolon) {
        content = true;
        continue;
      }
      if (!content) return yield* Effect.fail("Empty SQL statement");
      parts.push(bytes.subarray(start, token.end).toString());
      start = token.end;
      content = false;
    }
    if (content) parts.push(bytes.subarray(start).toString());
    if (!parts.length)
      return yield* Effect.fail("Add SQL before applying this migration");
    return parts.length === 1 ? [sql] : parts;
  },
);

// The TO of a view with REFRESH, which comes before every other clause. A view
// without it stores its own rows, and their columns, a user or a view can have
// the name of a clause. A query can also contain TO, in WITH FILL.
export function viewTarget(
  tokens: readonly { readonly text: string }[],
  from: number,
) {
  const i = tokens.findIndex(
    ({ text }, i) =>
      i >= from &&
      /^(TO|AS|\(|ENGINE|ORDER|PARTITION|PRIMARY|SAMPLE|TTL|DEFINER|SQL|EMPTY|COMMENT)$/i.test(
        text,
      ) &&
      !/^(ON|,|\.)$/i.test(tokens[i - 1]!.text),
  );
  return tokens[i]?.text.toUpperCase() === "TO" ? i : -1;
}

// Where the SETTINGS after an ALTER TABLE start, if it has any. Column settings
// are in parentheses, and are not these.
export function waitSettings(
  tokens: readonly { readonly text: string; readonly word: boolean }[],
) {
  const start = tokens.findLastIndex(
    (t, i) =>
      t.word &&
      t.text.toUpperCase() === "SETTINGS" &&
      tokens[i + 2]?.text === "=",
  );
  return tokens[0]?.text.toUpperCase() === "ALTER" && start > 0
    ? start
    : undefined;
}
// These only say how long ClickHouse waits. With 0 it answers before the change
// is done, and Clickbox would record it as done.
function refusedWaitSettings(names: readonly string[]) {
  for (let i = 0; i < names.length; i += 4) {
    const [quoted = "", , value = "", next] = names.slice(i, i + 4);
    const name = quoted.replace(/^([`"])(.*)\1$/, "$2");
    if (!/^(alter|mutations)_sync$/.test(name))
      return (
        "ALTER TABLE supports only alter_sync and mutations_sync in SETTINGS, not " +
        name
      );
    if (!/^[12]$/.test(value) || (next !== undefined && next !== ","))
      return (
        name +
        " must be 1 or 2, so that ClickHouse finishes the change before Clickbox records it"
      );
  }
  return undefined;
}

// An ALTER TABLE with several actions, each as a statement of its own. A comma
// starts a new action only before the words of one, because settings and TTLs
// have commas too. Validation compares the count with the parser's.
const action =
  /^(ADD|ALTER|ATTACH|CLEAR|COMMENT|DELETE|DETACH|DROP|FETCH|FORGET|FREEZE|MATERIALIZE|MODIFY|MOVE|REMOVE|RENAME|REPLACE|RESET|UNFREEZE|UPDATE)$/i;
const alterActions = Effect.fn("SQL.alterActions")(function* (sql: string) {
  const tokens = yield* editorTokens(sql);
  const word = (i: number) =>
    tokens[i]?.word ? tokens[i].text.toUpperCase() : "";
  const target = tokens[2]?.text ?? "";
  if (word(0) !== "ALTER" || word(1) !== "TABLE" || word(4) === "QUERY")
    return undefined;
  const starts = [3];
  let depth = 0;
  for (const [i, { text }] of tokens.entries()) {
    if (["(", "[", "{"].includes(text)) depth++;
    if ([")", "]", "}"].includes(text)) depth--;
    if (!depth && text === "," && action.test(word(i + 1)) && word(i + 2))
      starts.push(i + 1);
  }
  if (starts.length === 1) return undefined;
  const last = tokens.at(-1)?.text === ";" ? tokens.length - 1 : tokens.length;
  const end = waitSettings(tokens) ?? last;
  const bytes = Buffer.from(sql);
  return {
    target,
    settings: bytes
      .subarray(tokens[end]?.begin ?? bytes.length, tokens[last - 1]!.end)
      .toString(),
    actions: starts.map(
      (start, i) =>
        "ALTER TABLE " +
        target +
        " " +
        bytes
          .subarray(
            tokens[start]!.begin,
            tokens[(starts[i + 1] ?? end + 1) - 2]!.end,
          )
          .toString(),
    ),
  };
});

export const classifyMigration = (sql: string) =>
  classifyActions(sql).pipe(
    // Any part of a refused statement can be the source of a dictionary. This
    // only replaces the message, because an index can have the name source. A
    // statement that is accepted here still has to parse, and that error has no
    // SQL either: see syntaxMessage.
    Effect.catch((reason) =>
      Effect.tryPromise(() => tokenize(sql)).pipe(
        Effect.orElseSucceed(() => []),
        Effect.flatMap((tokens) => {
          const read = readTokens(tokens.filter((t) => isSignificant(t.type)));
          return Effect.fail(
            hidesSource(read) && !startsDictionary(read)
              ? "This statement contains the definition of a dictionary, so Clickbox does not show it. End the statement before it with a semicolon, and start the definition with CREATE DICTIONARY."
              : reason,
          );
        }),
      ),
    ),
    Effect.withSpan("SQL.classifyMigration"),
  );
const classifyActions = Effect.fnUntraced(function* (sql: string) {
  const several = yield* alterActions(sql);
  if (!several) return yield* classifyStatement(sql);
  const { target, settings } = several;
  const actions = [];
  for (const sql of several.actions) {
    // Each action is checked with the settings, which apply to all of them.
    const step = yield* classifyStatement(sql + " " + settings);
    actions.push({ ...step, sql });
  }
  return { kind: "alter", target, actions } as const;
});

// Use ClickHouse's lexer for statement boundaries, including heredocs and
// nested comments. Preserve the original bytes for checksums and execution.
const classifyStatement = Effect.fn("SQL.classifyStatement")(function* (
  sql: string,
) {
  const all = yield* Effect.tryPromise(() => tokenize(sql));
  const tokens = all.filter((t) => isSignificant(t.type));
  if (tokens.at(-1)?.type === TokenType.Semicolon) tokens.pop();
  if (tokens.some((t) => isError(t.type) || t.type === TokenType.Semicolon))
    return yield* Effect.fail("Expected one complete SQL statement");
  // Before anything else can repeat a part of it.
  const dictionary = dictionaryStatement(all, tokens);
  if (dictionary && "refused" in dictionary)
    return yield* Effect.fail(dictionary.refused);
  if (dictionary) return dictionary;
  // The settings of MODIFY QUERY belong to the query, and those of MODIFY
  // REFRESH to the schedule.
  const settings =
    tokens[3]?.text.toUpperCase() === "MODIFY" &&
    /^(QUERY|REFRESH)$/i.test(tokens[4]?.text ?? "")
      ? undefined
      : waitSettings(
          tokens.map((t) => ({
            text: t.text,
            word: t.type === TokenType.BareWord,
          })),
        );
  if (settings !== undefined) {
    const refused = refusedWaitSettings(
      tokens
        .splice(settings)
        .slice(1)
        .map((t) => t.text),
    );
    if (refused) return yield* Effect.fail(refused);
  }
  const words = tokens.map((t) =>
    t.type === TokenType.BareWord ? t.text.toUpperCase() : "",
  );
  const names = tokens.map((t) => t.text);
  // Settings can loosen what a write accepts. A CREATE is reviewed clause by
  // clause later, so only its settings may pass here, and those of a new column,
  // which are in parentheses.
  const addsColumn =
    words[0] === "ALTER" && words[3] === "ADD" && words[4] === "COLUMN";
  // Validation reviews the settings of a schedule by name.
  const changesRefresh =
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[3] === "MODIFY" &&
    words[4] === "REFRESH";
  if (
    changesRefresh &&
    words.includes("APPEND") &&
    words.includes("SETTINGS", words.lastIndexOf("APPEND"))
  )
    return yield* Effect.fail(
      "MODIFY REFRESH supports no SETTINGS after APPEND. Write the settings of the schedule before it",
    );
  const copy = tableCopy(tokens);
  if (
    !copy &&
    words[0] !== "CREATE" &&
    words.some(
      (word, i) =>
        word === "SETTINGS" &&
        !(addsColumn && names[i + 1] === "(") &&
        !changesRefresh,
    )
  )
    return yield* Effect.fail(refusedSettings(words, names));
  if (words.join(" ").includes("ON CLUSTER"))
    return yield* Effect.fail(
      "ON CLUSTER is not supported. Migrations run against one server",
    );
  if (words.includes("ASYNC"))
    return yield* Effect.fail(
      "ASYNC is not supported. Quote it with backticks if it is a name",
    );
  // Consume the entire token sequence. Never admit a trailing ALTER clause.
  const validName = (i: number) => /^[a-z_]\w*$/i.test(names[i] ?? "");
  // DROP TABLE, DROP VIEW and DROP COLUMN take one name, after IF EXISTS or not.
  const dropped = (i: number) => {
    const ifExists = words[i] === "IF" && words[i + 1] === "EXISTS";
    const at = ifExists ? i + 2 : i;
    return validName(at) && tokens.length === at + 1
      ? { name: names[at]!, ...(ifExists && { ifExists }) }
      : undefined;
  };
  if (
    tokens.length === 5 &&
    words[0] === "RENAME" &&
    words[1] === "TABLE" &&
    words[3] === "TO" &&
    validName(2) &&
    validName(4)
  )
    return { kind: "renameTable", target: names[2]!, to: names[4]! } as const;
  if (
    tokens.length === 5 &&
    words[0] === "EXCHANGE" &&
    words[1] === "TABLES" &&
    words[3] === "AND" &&
    validName(2) &&
    validName(4)
  )
    return {
      kind: "exchangeTables",
      target: names[2]!,
      to: names[4]!,
    } as const;
  if (words[0] === "DROP" && /^(TABLE|VIEW|DICTIONARY)$/.test(words[1]!)) {
    const { name: target, ...options } = dropped(2) ?? {};
    if (target && words[1] === "DICTIONARY")
      return { kind: "dropDictionary", target, ...options } as const;
    if (target && words[1] === "TABLE")
      return { kind: "dropTable", target, ...options } as const;
    if (target) return { kind: "dropView", target, ...options } as const;
  }
  if (
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[3] === "DROP" &&
    words[4] === "COLUMN" &&
    validName(2)
  ) {
    const { name: column, ...options } = dropped(5) ?? {};
    if (column)
      return {
        kind: "dropColumn",
        target: names[2]!,
        column,
        ...options,
      } as const;
  }
  if (
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[3] === "MODIFY" &&
    words[4] === "QUERY" &&
    validName(2) &&
    tokens.length > 5
  )
    return { kind: "modifyQuery", target: names[2]! } as const;
  if (changesRefresh && validName(2) && tokens.length > 5)
    return { kind: "modifyRefresh", target: names[2]! } as const;
  if (words[0] === "ALTER" && words[1] === "TABLE" && words[4] === "TTL") {
    const target = names[2]!;
    if (words[3] === "MODIFY") return { kind: "modifyTTL", target } as const;
    if (words[3] === "REMOVE" && tokens.length === 5)
      return { kind: "removeTTL", target } as const;
  }
  if (
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[3] === "MODIFY" &&
    words[4] === "COMMENT" &&
    validName(2) &&
    tokens.length === 6
  )
    return { kind: "modifyComment", target: names[2]! } as const;
  if (
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[4] === "COLUMN" &&
    validName(2) &&
    validName(5)
  ) {
    const column = { target: names[2]!, column: names[5]! };
    if (words[3] === "MODIFY" && words[6] === "TTL" && tokens.length > 7)
      return { kind: "modifyColumnTTL", ...column } as const;
    if (
      words[3] === "MODIFY" &&
      words[6] === "REMOVE" &&
      words[7] === "TTL" &&
      tokens.length === 8
    )
      return { kind: "removeColumnTTL", ...column } as const;
    // Validation refuses any other clause after these.
    const clause =
      words[6] === "REMOVE" && tokens.length === 8 ? words[7] : words[6];
    if (words[3] === "MODIFY" && (clause === "CODEC" || clause === "COMMENT"))
      return {
        kind: words.includes("CODEC", 6) ? "modifyCodec" : "commentColumn",
        ...column,
      } as const;
    if (words[3] === "COMMENT" && tokens.length === 7)
      return { kind: "commentColumn", ...column } as const;
    if (words[3] === "MODIFY") {
      const remove =
        words[6] === "REMOVE" && words[7] === "DEFAULT" && tokens.length === 8;
      if (
        remove ||
        (validName(6) &&
          (tokens.length === 7 ||
            (words[7] === "DEFAULT" &&
              (tokens.length === 9 ||
                (tokens.length === 10 && names[8] === "-")))))
      )
        return {
          kind: "modifyColumn",
          target: names[2]!,
          column: names[5]!,
          dataType: remove ? undefined : names[6],
        } as const;
    }
    if (
      words[3] === "RENAME" &&
      words[6] === "TO" &&
      validName(7) &&
      tokens.length === 8
    )
      return {
        kind: "renameColumn",
        target: names[2]!,
        column: names[5]!,
        to: names[7]!,
      } as const;
  }
  if (words[0] === "INSERT" && words[1] === "INTO")
    return {
      kind: "insert",
      target: tokens[2]?.text ?? "",
      literalSeed: literalSeed(tokens),
      // Of a table that a rebuild replaces.
      ...(copy ? { copy } : {}),
    } as const;
  if (words[0] === "CREATE" && words[1] === "TABLE")
    return {
      kind: "create",
      target: tokens[words[2] === "IF" ? 5 : 2]?.text ?? "",
    } as const;
  if (
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[3] === "ADD" &&
    words[4] === "COLUMN"
  )
    return { kind: "addColumn", target: tokens[2]?.text ?? "" } as const;
  if (words[0] === "ALTER" && words[1] === "TABLE" && words[4] === "INDEX") {
    const target = tokens[2]?.text ?? "";
    if (words[3] === "ADD") return { kind: "addIndex", target } as const;
    if (words[3] === "DROP") return { kind: "dropIndex", target } as const;
  }
  if (
    words[0] === "ALTER" &&
    words[1] === "TABLE" &&
    words[4] === "PROJECTION"
  ) {
    const target = tokens[2]?.text ?? "";
    if (words[3] === "ADD") return { kind: "addProjection", target } as const;
    if (words[3] === "DROP") return { kind: "dropProjection", target } as const;
    if (words[3] === "MATERIALIZE")
      return { kind: "materializeProjection", target } as const;
    if (words[3] === "CLEAR")
      return { kind: "clearProjection", target } as const;
  }
  if (words[0] === "ALTER" && words[1] === "TABLE" && words[4] === "SETTING") {
    const target = tokens[2]?.text ?? "";
    if (words[3] === "MODIFY")
      return { kind: "modifySetting", target } as const;
    if (words[3] === "RESET") return { kind: "resetSetting", target } as const;
  }
  if (
    words[0] === "CREATE" &&
    words[1] === "MATERIALIZED" &&
    words[2] === "VIEW"
  ) {
    const name = words.slice(3, 6).join(" ") === "IF NOT EXISTS" ? 6 : 3;
    const refresh = words[name + 1] === "REFRESH";
    const to = refresh ? viewTarget(tokens, name + 2) : name + 1;
    if (words[to] === "TO")
      return {
        kind: "view",
        target: names[name] ?? "",
        destination: names[to + 1] ?? "",
        ...(refresh ? { refresh } : {}),
        // Without APPEND, every refresh replaces the TO table.
        ...(refresh && words[to - 1] !== "APPEND" ? { replaces: refresh } : {}),
      } as const;
    // Only adoption writes this, always with the columns. The caller refuses it
    // everywhere else.
    if (name === 3 && names[4] === "(")
      return { kind: "storedView", target: names[3] ?? "" } as const;
  }
  const replace = words.slice(0, 4).join(" ") === "CREATE OR REPLACE VIEW";
  if (replace || (words[0] === "CREATE" && words[1] === "VIEW")) {
    const name = replace ? 4 : words[2] === "IF" && words[3] === "NOT" ? 5 : 2;
    return {
      kind: "ordinaryView",
      target: names[name] ?? "",
      ...(replace ? { replace } : {}),
    } as const;
  }
  return yield* Effect.fail(refusedStatement(words, names));
});

// A comment is not checked, and one in a source is likely to be an old address or
// password.
const readTokens = (tokens: readonly Token[]) =>
  tokens.map(({ text, type }) => ({
    text,
    word: type === TokenType.BareWord,
    number: type === TokenType.Number,
  }));
const startsDictionary = (read: ReturnType<typeof readTokens>) =>
  /^CREATE (OR REPLACE )?DICTIONARY\b/i.test(
    read
      .slice(0, 4)
      .map((t) => (t.word ? t.text : "?"))
      .join(" "),
  );
function dictionaryStatement(all: readonly Token[], tokens: readonly Token[]) {
  const read = readTokens(tokens);
  if (!startsDictionary(read)) return undefined;
  const found = readDictionary(read);
  if ("refused" in found) return found;
  const [from, to] = found.source;
  if (
    all.some(
      (t) =>
        t.type === TokenType.Comment &&
        t.begin > tokens[from]!.begin &&
        t.end < tokens[to - 1]!.end,
    )
  )
    return {
      refused:
        "Move the comment out of SOURCE. Clickbox does not check comments for credentials.",
    };
  return {
    kind: "dictionary",
    target: found.name,
    columns: found.columns,
    attributes: found.attributes,
    key: found.key,
    ...(found.replace && { replace: true as const }),
    ...(found.table !== undefined && { source: found.table }),
    ...(found.collection !== undefined && { collection: found.collection }),
  } as const;
}

// These only explain a refusal. The checks above decide it.
function refusedSettings(words: readonly string[], names: readonly string[]) {
  // The clause is always followed by name = value. Column settings add a
  // parenthesis. Anything else is an unquoted name.
  if (
    !words.some(
      (word, i) =>
        word === "SETTINGS" &&
        (names[i + 2] === "=" ||
          (names[i + 1] === "(" && names[i + 3] === "=")),
    )
  )
    return "Quote names spelled SETTINGS with backticks";
  return "SETTINGS is only supported on CREATE TABLE and after ALTER TABLE";
}

const alterObjects = new Set([
  "COLUMN",
  "INDEX",
  "PROJECTION",
  "CONSTRAINT",
  "STATISTICS",
  "TTL",
  "SETTING",
  "QUERY",
  "REFRESH",
  "COMMENT",
  "PARTITION",
  "PART",
  "ORDER",
  "SAMPLE",
  "DEFINER",
  "SQL",
]);
export const needsTarget =
  "CREATE MATERIALIZED VIEW needs an explicit TO table straight after its name";
function refusedStatement(words: readonly string[], names: readonly string[]) {
  const expected =
    "Expected CREATE TABLE, ALTER TABLE ADD COLUMN, CREATE VIEW, CREATE MATERIALIZED VIEW ... TO or literal INSERT";
  const refuse = (what: string) => what + " is not supported. " + expected;
  const [verb = "", object = ""] = words;
  if (!verb) return expected;
  if (verb === "CREATE" && object === "MATERIALIZED") {
    const next = words[3] === "IF" ? 7 : 4;
    if (names[next] === ".")
      return "Database qualifiers are not supported on CREATE MATERIALIZED VIEW";
    if (words[next] === "REFRESH")
      return "A view with REFRESH needs an explicit TO table after its schedule";
    return needsTarget;
  }
  if (verb === "CREATE" && object === "OR")
    return refuse("CREATE OR REPLACE " + (words[3] ?? ""));
  if (verb === "ALTER" && object === "TABLE") {
    if (names[3] === ".")
      return "Database qualifiers are not supported on ALTER TABLE";
    const [action = "", target = ""] = words.slice(3);
    if (target === "COLUMN" && action === "MODIFY")
      return "MODIFY COLUMN supports one plain type with an optional literal DEFAULT, or a CODEC, COMMENT or TTL without the type";
    if (target === "COLUMN" && action === "DROP")
      return "DROP COLUMN supports one unquoted column, and only IF EXISTS as an option";
    if (target === "COLUMN" && /^(COMMENT|RENAME)$/.test(action))
      return action + " COLUMN supports one unquoted column without options";
    return refuse(
      "ALTER TABLE " + action + (alterObjects.has(target) ? " " + target : ""),
    );
  }
  if (verb === "RENAME" && object === "TABLE")
    return "RENAME TABLE supports one unqualified table without options";
  if (verb === "EXCHANGE" && object === "TABLES")
    return "EXCHANGE TABLES supports two unqualified tables without options";
  if (verb === "SYSTEM" && words.includes("DICTIONARY"))
    return `SYSTEM RELOAD DICTIONARY is not supported in a migration, because it changes no definition and its result depends on another system. A new dictionary loads when it is first used. To load it now, run this yourself: SYSTEM RELOAD DICTIONARY ${words.length === 4 && /^[a-z_]\w*$/i.test(names[3]!) ? names[3] : "<name>"}`;
  if (verb === "DROP" && /^(TABLE|VIEW|DICTIONARY)$/.test(object))
    return (
      "DROP " +
      object +
      " supports one unqualified " +
      object.toLowerCase() +
      ", and only IF EXISTS as an option"
    );
  return refuse((verb + " " + object).trim());
}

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

// The copy of a rebuild: INSERT INTO t (a, b) SELECT a, b FROM s. The setting is
// the only one allowed, and MATERIALIZED columns need it.
function tableCopy(tokens: readonly Token[]) {
  const text = (i: number) => tokens[i]?.text ?? "";
  const words = (at: number, sql: string) =>
    sql.split(" ").every((word, i) => text(at + i).toUpperCase() === word);
  const list = (start: number) => {
    const columns: string[] = [];
    let end = start;
    do {
      const { type, text: name = "" } = tokens[end] ?? {};
      if (type !== TokenType.BareWord && !/^[`"]/.test(name)) return undefined;
      columns.push(name.replace(/^([`"])([^]*)\1$/, "$2"));
      end += 2;
    } while (text(end - 1) === ",");
    return { columns, end: end - 1 };
  };
  if (!words(0, "INSERT INTO") || text(3) !== "(") return undefined;
  const into = list(4);
  if (!into || text(into.end) !== ")") return undefined;
  const computed = words(
    into.end + 1,
    "SETTINGS INSERT_ALLOW_MATERIALIZED_COLUMNS = 1",
  );
  const select = into.end + 1 + (computed ? 4 : 0);
  if (!words(select, "SELECT")) return undefined;
  const from = list(select + 1);
  const name = /^[a-z_]\w*$/i;
  if (
    !from ||
    !words(from.end, "FROM") ||
    tokens.length !== from.end + 2 ||
    !name.test(text(2)) ||
    !name.test(text(from.end + 1)) ||
    from.columns.join("\n") !== into.columns.join("\n")
  )
    return undefined;
  return { from: text(from.end + 1), columns: into.columns, computed };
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

export const comments = (sql: string) =>
  Effect.tryPromise(() => tokenize(sql)).pipe(
    Effect.map((tokens) =>
      tokens.filter((t) => t.type === TokenType.Comment).map((t) => t.text),
    ),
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
