import { editorTokens, type EditorToken } from "@clickbox/core/lexer";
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

// What follows the name of each column in a rendered CREATE TABLE. ClickHouse
// quotes column names there, and does not quote INDEX and the like.
export function columnDeclarations(
  sql: string,
  tokens: readonly EditorToken[],
) {
  const bytes = Buffer.from(sql);
  const found = new Map<
    string,
    { sql: string; default: boolean; ttl: boolean }
  >();
  let depth = 0;
  let start = 0;
  for (const [i, t] of tokens.entries()) {
    if (t.text === "(" && !depth++) start = i + 1;
    if (t.text === ")") depth--;
    const end = !depth && t.text === ")";
    if (!end && !(depth === 1 && t.text === ",")) continue;
    const [name, ...rest] = tokens.slice(start, i);
    start = i + 1;
    if (name?.text.startsWith("`") && rest.length) {
      let level = 0;
      const clauses = rest.filter((r) => {
        if (r.text === ")") level--;
        const outer = !level;
        if (r.text === "(") level++;
        return outer && r.word;
      });
      const has = (clause: string) =>
        clauses.some((r) => r.text.toUpperCase() === clause);
      found.set(name.text.slice(1, -1), {
        sql: bytes.toString("utf8", rest[0]!.begin, rest.at(-1)!.end),
        default: has("DEFAULT") || has("MATERIALIZED"),
        ttl: has("TTL"),
      });
    }
    if (end) break;
  }
  return found;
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
  const tail = storage < 0 ? [] : tokens.slice(storage);
  return { defaults, computed, storage: tail.map((t) => t.text).join(" ") };
}
export { editorTokens };

// Whether a step changes a table that its own migration created. Its rows, if
// any, also come from that migration.
export const changesNewTable = (
  step: MigrationSteps[number],
  steps: MigrationSteps,
) => {
  const migration = (path: string) => path.split("/")[0];
  return steps
    .slice(0, steps.indexOf(step))
    .some(
      (s) =>
        s.kind === "create" &&
        s.target === step.target &&
        migration(s.path) === migration(step.path) &&
        !/^\s*CREATE\s+TABLE\s+IF\b/i.test(s.sql),
    );
};
export const expires = (step: MigrationSteps[number]) =>
  step.kind === "addColumn" && !!step.ttl;

export function classify(
  step: MigrationSteps[number],
  steps: MigrationSteps,
  rewrite = false,
) {
  const { kind, target, sql } = step;
  const destructive = kind === "dropTable" || kind === "dropColumn";
  const behavioral = kind === "modifyColumn" && !rewrite;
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
      kind === "renameTable" ||
      kind === "modifyColumn" ||
      // A TTL deletes values that are older than it allows.
      (expires(step) && !changesNewTable(step, steps)),
  };
}
