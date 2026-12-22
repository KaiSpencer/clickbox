import {
  isError,
  isSignificant,
  tokenize,
  type Token,
  TokenType,
} from "@clickhouse/lexer";
import * as Effect from "effect/Effect";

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

// The TO of a view with REFRESH. A user, a view or a table can have the name of
// a clause, and a query can also contain TO, in WITH FILL.
export function viewTarget(
  tokens: readonly { readonly text: string }[],
  from: number,
) {
  const i = tokens.findIndex(
    ({ text }, i) =>
      i >= from &&
      /^(TO|AS)$/i.test(text) &&
      !/^(ON|,|\.)$/i.test(tokens[i - 1]!.text),
  );
  return tokens[i]?.text.toUpperCase() === "TO" ? i : -1;
}

// Use ClickHouse's lexer for statement boundaries, including heredocs and
// nested comments. Preserve the original bytes for checksums and execution.
export const classifyMigration = Effect.fn("SQL.classifyMigration")(function* (
  sql: string,
) {
  const tokens = (yield* Effect.tryPromise(() => tokenize(sql))).filter((t) =>
    isSignificant(t.type),
  );
  if (tokens.at(-1)?.type === TokenType.Semicolon) tokens.pop();
  if (tokens.some((t) => isError(t.type) || t.type === TokenType.Semicolon))
    return yield* Effect.fail("Expected one complete SQL statement");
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
    words[0] === "DROP" &&
    words[1] === "TABLE" &&
    validName(2) &&
    tokens.length === 3
  )
    return { kind: "dropTable", target: names[2]! } as const;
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
    if (words[3] === "DROP" && tokens.length === 6)
      return {
        kind: "dropColumn",
        target: names[2]!,
        column: names[5]!,
      } as const;
  }
  if (
    words[0] === "DROP" &&
    words[1] === "VIEW" &&
    validName(2) &&
    tokens.length === 3
  )
    return { kind: "dropView", target: names[2]! } as const;
  if (words[0] === "INSERT" && words[1] === "INTO")
    return {
      kind: "insert",
      target: tokens[2]?.text ?? "",
      literalSeed: literalSeed(tokens),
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
      } as const;
  }
  return yield* Effect.fail(refusedStatement(words, names));
});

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
  return "SETTINGS is only supported on CREATE TABLE";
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
function refusedStatement(words: readonly string[], names: readonly string[]) {
  const expected =
    "Expected CREATE TABLE, ALTER TABLE ADD COLUMN, CREATE MATERIALIZED VIEW ... TO or literal INSERT";
  const refuse = (what: string) => what + " is not supported. " + expected;
  const [verb = "", object = ""] = words;
  if (!verb) return expected;
  if (verb === "CREATE" && object === "MATERIALIZED") {
    const next = words[3] === "IF" ? 7 : 4;
    if (names[next] === ".")
      return "Database qualifiers are not supported on CREATE MATERIALIZED VIEW";
    if (words[next] === "REFRESH")
      return "A view with REFRESH needs an explicit TO table after its schedule";
    return "CREATE MATERIALIZED VIEW needs an explicit TO table straight after its name";
  }
  if (verb === "CREATE" && object === "OR")
    return refuse("CREATE OR REPLACE " + (words[3] ?? ""));
  if (verb === "ALTER" && object === "TABLE") {
    if (names[3] === ".")
      return "Database qualifiers are not supported on ALTER TABLE";
    const [action = "", target = ""] = words.slice(3);
    if (target === "COLUMN" && action === "MODIFY")
      return "MODIFY COLUMN supports one plain type with an optional literal DEFAULT, or a CODEC, COMMENT or TTL without the type";
    if (target === "COLUMN" && /^(COMMENT|DROP|RENAME)$/.test(action))
      return action + " COLUMN supports one unquoted column without options";
    return refuse(
      "ALTER TABLE " + action + (alterObjects.has(target) ? " " + target : ""),
    );
  }
  if ((verb === "DROP" || verb === "RENAME") && object === "TABLE")
    return verb + " TABLE supports one unqualified table without options";
  if (verb === "DROP" && object === "VIEW")
    return "DROP VIEW supports one unqualified view without options";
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
