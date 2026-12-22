import { editorTokens, type EditorToken } from "@clickbox/core/lexer";
import { storageSettings } from "./definition.ts";
import type { MigrationSteps } from "./source.ts";

// A DEFAULT that is the same for every row.
export const literalText = /^('[^]*'|-?\d+)$/;
export const integer = /^(U?Int)(8|16|32|64)$/;
export function widening(from: string, to: string) {
  const a = integer.exec(from),
    b = integer.exec(to);
  return !!a && !!b && a[1] === b[1] && Number(a[2]) < Number(b[2]);
}

// Keep the original token. WASM's numeric Literal value loses precision for UInt64.
export function literal(type: string, tokens: readonly EditorToken[]) {
  const value = tokens.map((t) => t.text).join("");
  if (type === "String")
    return tokens.length === 1 && value.startsWith("'") && value.endsWith("'");
  const match = integer.exec(type);
  if (!match || !/^-?\d{1,20}$/.test(value)) return false;
  const signed = match[1] === "Int";
  const limit = 1n << BigInt(Number(match[2]) - Number(signed));
  return BigInt(value) >= (signed ? -limit : 0n) && BigInt(value) < limit;
}

export function activeTables(steps: MigrationSteps) {
  const names = new Set<string>();
  for (const s of steps) {
    if (s.kind === "create") names.add(s.target);
    if (s.kind === "dropTable" || s.kind === "renameTable")
      names.delete(s.target);
    if (s.kind === "renameTable") names.add(s.to);
  }
  return names;
}

// The text of a column's DEFAULT, up to the next column or column clause.
const afterDefault = new Set([
  "COMMENT",
  "CODEC",
  "TTL",
  "STATISTICS",
  "SETTINGS",
  "COLLATE",
  "PRIMARY",
]);
// After these a word is an operand, even if it is spelled like a clause.
const awaitsOperand =
  /^(AND|OR|NOT|IN|LIKE|ILIKE|BETWEEN|IS|DIV|MOD|GLOBAL|REGEXP|CASE|WHEN|THEN|ELSE|INTERVAL)$/i;
function expressionEnd(tokens: readonly EditorToken[], start: number) {
  let depth = 0;
  let i = start;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    const previous = tokens[i - 1]!;
    if (!depth && (t.text === "," || t.text === ")")) break;
    if (!depth && i > start) {
      const operand = previous.word
        ? !awaitsOperand.test(previous.text)
        : previous.number || /^['"`)\]}]/.test(previous.text);
      if (operand && t.word && afterDefault.has(t.text.toUpperCase())) break;
    }
    if ("([{".includes(t.text)) depth++;
    if (")]}".includes(t.text)) depth--;
  }
  return i;
}
// Keep operators and names apart as the engine wrote them.
const expression = (tokens: readonly EditorToken[], start: number) =>
  tokens
    .slice(start, expressionEnd(tokens, start))
    .reduce(
      (value, t, i, list) =>
        value + (i && t.begin > list[i - 1]!.end ? " " : "") + t.text,
      "",
    );

// The expression after each DEFAULT, MATERIALIZED, ALIAS and EPHEMERAL in the
// column list, in the order they are written.
export function defaultExpressions(tokens: readonly EditorToken[]) {
  const found: (readonly EditorToken[])[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.text === "(") depth++;
    if (t.text === ")" && !--depth) break;
    if (
      depth === 1 &&
      t.word &&
      /^(DEFAULT|MATERIALIZED|ALIAS|EPHEMERAL)$/i.test(t.text) &&
      !["(", ","].includes(tokens[i - 1]?.text ?? "")
    ) {
      // EPHEMERAL may stand alone.
      const next = tokens[i + 1];
      const alone =
        t.text.toUpperCase() === "EPHEMERAL" &&
        next?.word &&
        afterDefault.has(next.text.toUpperCase());
      const end = alone ? i + 1 : expressionEnd(tokens, i + 1);
      found.push(tokens.slice(i + 1, end));
      i = end - 1;
    }
  }
  return found;
}

// The original text of tokens. Migrations need two names quoted that
// ClickHouse does not quote inside an expression.
function written(bytes: Buffer, tokens: readonly EditorToken[]) {
  let result = "";
  let from = tokens[0]?.begin ?? 0;
  for (const [i, { text, word, begin, end }] of tokens.entries()) {
    const quote =
      word &&
      (/^async$/i.test(text) ||
        (/^settings$/i.test(text) && tokens[i + 1]?.text !== "("));
    result +=
      bytes.toString("utf8", from, begin) + (quote ? "`" + text + "`" : text);
    from = end;
  }
  return result;
}
// The parser rounds large numbers, so compare these as they are written.
const numbersIn = (tokens: readonly EditorToken[]) =>
  tokens
    .filter((t) => t.number)
    .map((t) => t.text)
    .join();
export type Clause = { readonly sql: string; readonly numbers: string };

// After these, a word is a name even if it is spelled like a clause.
const beforeName =
  /^(BY|KEY|WHERE|SET|DEFAULT|MATERIALIZED|ALIAS|AND|OR|NOT|IN|LIKE|ILIKE|BETWEEN|IS|AS|DIV|MOD|GLOBAL|REGEXP|CASE|WHEN|THEN|ELSE|INTERVAL)$/;
// These can follow another such word. The others then are names themselves.
const prefix = /^(NOT|CASE|INTERVAL)$/;
const negated = /^(IN|LIKE|ILIKE|BETWEEN)$/;
function startsClause(tokens: readonly EditorToken[], i: number): boolean {
  const previous = tokens[i - 1];
  if (!previous) return false;
  if (!previous.word)
    return previous.number || /^['"`)\]}]/.test(previous.text);
  if (!beforeName.test(previous.text)) return true;
  if (prefix.test(previous.text)) return false;
  const before = tokens[i - 2];
  if (before?.text === "NOT" && negated.test(previous.text)) return false;
  // In ORDER BY KEY TTL d, KEY is a column.
  return (
    !!before?.word &&
    beforeName.test(before.text) &&
    !startsClause(tokens, i - 1)
  );
}
// Where the TTL of a rendered table or column starts and ends. ClickHouse
// writes its clauses in capitals.
function ttlRange(tokens: readonly EditorToken[], after = 0) {
  let depth = 0;
  let start = -1;
  for (const [i, { text, word }] of tokens.entries()) {
    if (")]}".includes(text)) depth--;
    if (i >= after && !depth && word && startsClause(tokens, i)) {
      if (text === "TTL" && start < 0) start = i + 1;
      else if (start >= 0 && i > start && /^(SETTINGS|COMMENT)$/.test(text))
        return [start, i] as const;
    }
    if ("([{".includes(text)) depth++;
  }
  return start < 0 ? undefined : ([start, tokens.length] as const);
}

// The codec and the comment of a rendered column, as they are written.
const codecOf = (tokens: readonly EditorToken[]) => {
  const start = tokens.findIndex(
    (t, i) =>
      t.text === "CODEC" &&
      tokens[i + 1]?.text === "(" &&
      startsClause(tokens, i),
  );
  if (start < 0) return;
  let depth = 0;
  const end = tokens.findIndex(({ text }, i) => {
    if (i > start && text === "(") depth++;
    return i > start && text === ")" && !--depth;
  });
  return tokens.slice(start, end + 1);
};
const commentOf = (tokens: readonly EditorToken[]) => {
  const start = tokens.findIndex(
    (t, i) =>
      t.text === "COMMENT" &&
      tokens[i + 1]?.text.startsWith("'") &&
      startsClause(tokens, i),
  );
  return start < 0 ? undefined : tokens.slice(start + 1, start + 2);
};
// The comment of a rendered table comes last.
const tableComment = (tokens: readonly EditorToken[]) => {
  const end = tokens.length - Number(tokens.at(-1)?.text === ";");
  return tokens[end - 2]?.text === "COMMENT" &&
    tokens[end - 1]!.text.startsWith("'")
    ? end - 2
    : undefined;
};

// What follows the name of each column and index in a rendered CREATE TABLE,
// and every TTL. ClickHouse quotes column names there, and does not quote INDEX.
export function clausesOf(sql: string, all: readonly EditorToken[]) {
  const tokens = all.at(-1)?.text === ";" ? all.slice(0, -1) : all;
  const bytes = Buffer.from(sql);
  const clause = (part: readonly EditorToken[]): Clause => ({
    sql: written(bytes, part),
    numbers: numbersIn(part),
  });
  const columns = new Map<string, Clause>();
  const indexes = new Map<string, Clause>();
  const ttls = new Map<string, Clause>();
  const codecs = new Map<string, string>();
  const comments = new Map<string, string>();
  let depth = 0;
  let start = 0;
  let list = 0;
  for (const [i, t] of tokens.entries()) {
    if (["(", "[", "{"].includes(t.text) && !depth++) start = i + 1;
    if ([")", "]", "}"].includes(t.text)) depth--;
    const end = !depth && t.text === ")";
    if (!end && !(depth === 1 && t.text === ",")) continue;
    const index = tokens[start]?.text === "INDEX";
    const [name, ...rest] = tokens.slice(start + Number(index), i);
    start = i + 1;
    if (name && (index || name.text.startsWith("`")) && rest.length) {
      const key = name.text.replace(/^`([^]*)`$/, "$1");
      (index ? indexes : columns).set(key, clause(rest));
      const ttl = !index && ttlRange(rest);
      if (ttl) ttls.set(key, clause(rest.slice(...ttl)));
      const codec = !index && codecOf(rest);
      if (codec) codecs.set(key, clause(codec).sql);
      const comment = !index && commentOf(rest);
      if (comment) comments.set(key, clause(comment).sql);
    }
    if (end) {
      list = i + 1;
      break;
    }
  }
  const range = ttlRange(tokens, list);
  const comment = tableComment(tokens);
  return {
    columns,
    indexes,
    ttls,
    codecs,
    comments,
    comment: comment === undefined ? undefined : tokens[comment + 1]!.text,
    ttl: range && clause(tokens.slice(...range)),
  };
}

const computedKind = /^(MATERIALIZED|ALIAS|EPHEMERAL)$/i;
export function describe(tokens: readonly EditorToken[]) {
  const defaults = new Map<string, string>();
  // Columns whose value ClickHouse computes, or that only an INSERT reads.
  const computed = new Set<string>();
  let depth = 0,
    column = "",
    storage = -1;
  for (const [i, t] of tokens.entries()) {
    if (t.text === "(") depth++;
    if (t.text === ")") depth--;
    if (depth === 1 && ["(", ","].includes(tokens[i - 1]?.text ?? ""))
      column = t.text.replace(/^(["`])([^]*)\1$/, "$2");
    if (depth === 1 && t.word && t.text.toUpperCase() === "DEFAULT") {
      defaults.set(column, expression(tokens, i + 1));
    }
    if (depth === 1 && t.word && computedKind.test(t.text))
      computed.add(column);
    // Rendered definitions always write "ENGINE =". A table may be named engine.
    if (
      !depth &&
      t.word &&
      t.text.toUpperCase() === "ENGINE" &&
      tokens[i + 1]?.text === "="
    ) {
      storage = i;
      break;
    }
  }
  if (storage < 0) return { defaults, computed, storage: "" };
  // The TTL, the settings and the comment can change in place, unlike the rest.
  const [from, to] = ttlRange(tokens, storage) ?? [0, 0];
  const { start, end } = storageSettings(tokens) ?? { start: 0, end: 0 };
  const comment = tableComment(tokens) ?? tokens.length;
  const fixed = tokens.filter(
    (t, i) =>
      i >= storage &&
      i < comment &&
      t.text !== ";" &&
      !(i >= from - 1 && i < to) &&
      !(i >= start && i < end),
  );
  return { defaults, computed, storage: fixed.map((t) => t.text).join(" ") };
}
export { editorTokens };

// What validation learns about the steps, by path.
export type Reviewed = {
  // Type changes that rewrite stored values.
  rewrites: ReadonlySet<string>;
  // Statements that can delete what is stored, because they set a TTL or a
  // setting of a Memory table, and whether the table can have older rows.
  expiring: ReadonlyMap<string, boolean>;
};

export function classify(
  step: MigrationSteps[number],
  { rewrites, expiring }: Partial<Reviewed> = {},
) {
  const rewrite = !!rewrites?.has(step.path);
  const { kind, target, sql } = step;
  const destructive =
    kind === "dropTable" ||
    kind === "dropColumn" ||
    // ClickHouse deletes what has expired as soon as the TTL changes.
    ((kind === "modifyTTL" || kind === "modifyColumnTTL") &&
      expiring?.get(step.path) !== false) ||
    (kind === "modifySetting" && !!expiring?.get(step.path));
  const behavioral =
    kind === "dropIndex" ||
    kind === "removeTTL" ||
    kind === "removeColumnTTL" ||
    kind === "modifySetting" ||
    kind === "resetSetting" ||
    kind === "modifyQuery" ||
    (kind === "modifyColumn" && !rewrite);
  const breaking =
    destructive ||
    rewrite ||
    kind === "renameTable" ||
    kind === "renameColumn" ||
    kind === "dropView";
  return {
    kind,
    target,
    sql,
    ...("column" in step ? { column: step.column } : {}),
    ...("to" in step ? { to: step.to } : {}),
    compatibility: breaking
      ? "breaking"
      : behavioral
        ? "behavioral"
        : "additive",
    dataImpact: destructive ? "destructive" : rewrite ? "rewrite" : "none",
    approval:
      destructive ||
      kind === "dropView" ||
      kind === "modifyQuery" ||
      kind === "renameTable" ||
      kind === "modifyColumn" ||
      // This deletes values that are older than it allows.
      !!expiring?.get(step.path),
  };
}
