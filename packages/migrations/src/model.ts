import { editorTokens, type EditorToken } from "@clickbox/core/lexer";
import { storageSettings } from "./definition.ts";
import type { Reads } from "./facts.ts";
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

// Every action of an ALTER TABLE as a step of its own, with the path of the
// statement. For following what the steps do, never for running them.
type Written = MigrationSteps[number];
export type SingleStep = Exclude<Written, { kind: "alter" }>;
export const singleSteps = (steps: MigrationSteps): SingleStep[] =>
  steps.flatMap((step): SingleStep[] => {
    if (step.kind !== "alter") return [step];
    const { actions, path, digest, requires } = step;
    return actions.map((action) => ({
      ...action,
      path,
      digest,
      ...(requires && { requires }),
    }));
  });

// Whether a statement gives an object the name of its target. Every kind is
// here, so that a new one does not compile until somebody decides.
const givesName: { readonly [K in Written["kind"]]: boolean } = {
  create: true,
  view: true,
  storedView: true,
  ordinaryView: true,
  dictionary: true,
  // Gives its new name, which is not the target.
  renameTable: false,
  // Both names exist already.
  exchangeTables: false,
  alter: false,
  insert: false,
  addColumn: false,
  dropColumn: false,
  modifyColumn: false,
  renameColumn: false,
  commentColumn: false,
  modifyCodec: false,
  modifyColumnTTL: false,
  removeColumnTTL: false,
  modifyTTL: false,
  removeTTL: false,
  modifyComment: false,
  modifySetting: false,
  resetSetting: false,
  addIndex: false,
  dropIndex: false,
  addProjection: false,
  dropProjection: false,
  materializeProjection: false,
  clearProjection: false,
  modifyQuery: false,
  modifyRefresh: false,
  dropTable: false,
  dropView: false,
  dropDictionary: false,
};
/**
 * Every name that an object has had in this history. Without the journal, nobody
 * knows if a target has run a later drop or rename, so a name stays in the list.
 */
export const namesGiven = (steps: MigrationSteps) =>
  steps.flatMap((step) =>
    step.kind === "renameTable"
      ? [step.to]
      : givesName[step.kind]
        ? [step.target]
        : [],
  );

// Statements with the same key are applied together. A generated migration has
// no directory yet, only a number for each statement.
export const batchKey = (path: string) =>
  path.split("/")[0]!.replace(/#\d+$/, "");

// Apply can stop before the first statement of a migration that waits for a
// backfill.
export const waits = (
  pending: readonly { requires?: string | undefined; digest?: unknown }[],
  i: number,
) =>
  !!pending[i]!.requires &&
  (i === 0 || pending[i - 1]!.digest !== pending[i]!.digest);

// What is known by table name, after EXCHANGE TABLES a AND b.
export function exchange<A>(known: Map<string, A>, a: string, b: string) {
  const values = [known.get(b), known.get(a)];
  for (const [i, name] of [a, b].entries()) {
    known.delete(name);
    if (values[i] !== undefined) known.set(name, values[i]);
  }
}

// A migration that gives a table another layout: it creates a second table,
// copies the rows, swaps the names and renames the old table. Clickbox runs the
// copy as a job of its own, so the four statements must be alone in the
// migration. See docs/contributing/migration-design.md.
export const migrationOf = (path: string) => path.split("/")[0]!;
export function rebuildsIn(steps: MigrationSteps) {
  return steps.flatMap((copy) => {
    if (copy.kind !== "insert" || !copy.copy) return [];
    const migration = migrationOf(copy.path);
    const [create, second, swap, rename, ...rest] = steps.filter(
      (s) => migrationOf(s.path) === migration,
    );
    const table = copy.copy.from;
    const fresh = copy.target;
    return create?.kind === "create" &&
      create.target === fresh &&
      second === copy &&
      swap?.kind === "exchangeTables" &&
      swap.target === table &&
      swap.to === fresh &&
      rename?.kind === "renameTable" &&
      rename.target === fresh &&
      !rest.length &&
      !copy.requires
      ? [
          {
            migration,
            table,
            fresh,
            old: rename.to,
            create,
            copy,
            swap,
            rename,
          },
        ]
      : [];
  });
}
export type Rebuild = ReturnType<typeof rebuildsIn>[number];

// Follows two tables of a rebuild through the statements that ran after it.
// Undefined if one of them dropped the table.
export function afterRebuild(r: Rebuild, later: MigrationSteps) {
  let { table, old }: { table?: string; old?: string } = r;
  for (const step of singleSteps(later)) {
    const moved = (name: string | undefined) => {
      if (name === undefined) return undefined;
      if (step.kind === "dropTable" && step.target === name) return undefined;
      if (step.kind === "renameTable" && step.target === name) return step.to;
      if (step.kind !== "exchangeTables") return name;
      return step.target === name
        ? step.to
        : step.to === name
          ? step.target
          : name;
    };
    [table, old] = [moved(table), moved(old)];
  }
  return { table, old };
}

/**
 * The old tables that rebuilds have kept. One that somebody renamed or swapped
 * afterwards is a table like any other.
 */
export const keptTables = (steps: MigrationSteps) =>
  new Set(
    rebuildsIn(steps)
      .filter(
        (r) =>
          afterRebuild(r, steps.slice(steps.indexOf(r.rename) + 1)).old ===
          r.old,
      )
      .map((r) => r.old),
  );

// The job of a copy, in the journal of the backfills. The names of backfills
// have no colon. The UUID is that of the new table, so a copy that starts again
// with another table is another job.
export const rebuildJob = (migration: string, uuid: string) =>
  `rebuild:${migration}:${uuid}`;
export const rebuildOf = (job: string) => /^rebuild:([^:]+):/.exec(job)?.[1];
// Of a job, or of the path of one of its rows.
export const jobKind = (job: string) => (rebuildOf(job) ? "copy" : "backfill");
export const jobLabel = (job: string) => {
  const migration = rebuildOf(job);
  return migration ? "The copy of rebuild " + migration : "Backfill " + job;
};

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
// These join two operands, so another operand follows.
const infix =
  /^(AND|OR|NOT|IN|LIKE|ILIKE|BETWEEN|IS|AS|DIV|MOD|GLOBAL|REGEXP|WHEN|THEN|ELSE)$/i;
// These can start an operand. They can also be the names of columns.
const startsOperand = /^(NOT|CASE|INTERVAL)$/i;
const unit =
  /^((NANO|MICRO|MILLI)?SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)S?$/i;
function expressionEnd(tokens: readonly EditorToken[], start: number) {
  const symbol = (t: EditorToken | undefined) =>
    !t || (!t.word && !t.number && !/^['"`([{]/.test(t.text));
  // A clause that no expression can be mistaken for.
  const clause = (i: number) => {
    const next = tokens[i + 1]?.text ?? "";
    return /^COMMENT$/i.test(tokens[i]?.text ?? "")
      ? next.startsWith("'")
      : /^PRIMARY$/i.test(tokens[i]?.text ?? "")
        ? /^KEY$/i.test(next)
        : /^TTL$/i.test(tokens[i]?.text ?? "")
          ? // A column can have this name too, as in CASE ttl WHEN 1 or
            // INTERVAL ttl DAY.
            !symbol(tokens[i + 1]) &&
            !infix.test(next) &&
            !(/^INTERVAL$/i.test(tokens[i - 1]?.text ?? "") && unit.test(next))
          : /^(CODEC|STATISTICS|SETTINGS)$/i.test(tokens[i]?.text ?? "") &&
            next === "(";
  };
  let depth = 0;
  // Whether an operand comes next. A word is then not a clause.
  let operand = true;
  let i = start;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!depth && (t.text === "," || t.text === ")")) break;
    if ("([{".includes(t.text)) depth++;
    else if (")]}".includes(t.text)) {
      depth--;
      operand = false;
    } else if (depth) continue;
    else if (!operand && t.word) {
      if (afterDefault.has(t.text.toUpperCase())) break;
      operand = infix.test(t.text);
    } else if (t.word && startsOperand.test(t.text)) {
      const next = tokens[i + 1];
      operand =
        next?.text === "-" ||
        !(symbol(next) || clause(i + 1) || infix.test(next!.text)) ||
        /^WHEN$/i.test(next?.text ?? "");
      // In CASE WHEN a THEN b, WHEN is not a name.
      if (/^CASE$/i.test(t.text) && /^WHEN$/i.test(next?.text ?? "")) i++;
    } else operand = symbol(t);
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

const defaultKind = /^(DEFAULT|MATERIALIZED|ALIAS|EPHEMERAL)$/i;
// Where the expression after one of these words ends.
function defaultEnd(tokens: readonly EditorToken[], i: number) {
  // EPHEMERAL may stand alone.
  const next = tokens[i + 1];
  const alone =
    tokens[i]!.text.toUpperCase() === "EPHEMERAL" &&
    next?.word &&
    afterDefault.has(next.text.toUpperCase());
  return alone ? i + 1 : expressionEnd(tokens, i + 1);
}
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
      defaultKind.test(t.text) &&
      !["(", ","].includes(tokens[i - 1]?.text ?? "")
    ) {
      const end = defaultEnd(tokens, i);
      found.push(tokens.slice(i + 1, end));
      i = end - 1;
    }
  }
  return found;
}

// Migrations need two names quoted that ClickHouse does not quote inside an
// expression.
const quotedToken = (
  { text, word }: EditorToken,
  next: EditorToken | undefined,
) =>
  word &&
  (/^async$/i.test(text) || (/^settings$/i.test(text) && next?.text !== "("))
    ? "`" + text + "`"
    : text;
// The original text of tokens.
export function written(bytes: Buffer, tokens: readonly EditorToken[]) {
  let result = "";
  let from = tokens[0]?.begin ?? 0;
  for (const [i, token] of tokens.entries()) {
    result +=
      bytes.toString("utf8", from, token.begin) +
      quotedToken(token, tokens[i + 1]);
    from = token.end;
  }
  return result;
}
// The same on one line.
const oneLine = (tokens: readonly EditorToken[]) =>
  tokens
    .map((token, i) => {
      const before = tokens[i - 1];
      const space =
        before &&
        token.begin > before.end &&
        before.text !== "(" &&
        token.text !== ")";
      return (space ? " " : "") + quotedToken(token, tokens[i + 1]);
    })
    .join("");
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
  // In ORDER BY id + AND TTL d, AND is a column.
  if (
    before &&
    !before.word &&
    !before.number &&
    !/^['"`)\]}]/.test(before.text)
  )
    return true;
  if (before?.text === "NOT" && negated.test(previous.text)) return false;
  // In ORDER BY KEY TTL d, KEY is a column.
  return (
    !!before?.word &&
    beforeName.test(before.text) &&
    !startsClause(tokens, i - 1)
  );
}
// Where the TTL of a rendered column starts and ends, after its name.
function columnTTL(tokens: readonly EditorToken[]) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const { text, word } = tokens[i]!;
    if ("([{".includes(text)) depth++;
    if (")]}".includes(text)) depth--;
    if (depth || !word) continue;
    if (defaultKind.test(text)) i = defaultEnd(tokens, i) - 1;
    else if (text === "TTL")
      return [i + 1, expressionEnd(tokens, i + 1)] as const;
  }
  return undefined;
}
// The same for a rendered table. ClickHouse writes its clauses in capitals.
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

// The codec of a rendered column, as it is written. The parser rounds a large
// number, and ClickHouse writes ZSTD(-1) as one.
function codecIn(tokens: readonly EditorToken[]) {
  let depth = 0;
  let start = -1;
  for (const [i, { text }] of tokens.entries()) {
    if (text === "(") depth++;
    if (text === ")" && !--depth && start >= 0)
      return tokens.slice(start, i + 1);
    if (!depth && text === "CODEC" && tokens[i + 1]?.text === "(") start = i;
  }
  return undefined;
}

// The comment of a rendered table comes last.
const tableComment = (tokens: readonly EditorToken[]) => {
  const end = tokens.length - Number(tokens.at(-1)?.text === ";");
  return tokens[end - 2]?.text.toUpperCase() === "COMMENT" &&
    tokens[end - 1]!.text.startsWith("'")
    ? end - 2
    : undefined;
};

// What follows the name of each column, index and projection in a rendered
// CREATE TABLE, and every TTL. ClickHouse quotes column names there, and does
// not quote INDEX or PROJECTION.
export function clausesOf(sql: string, all: readonly EditorToken[]) {
  const tokens = all.at(-1)?.text === ";" ? all.slice(0, -1) : all;
  const bytes = Buffer.from(sql);
  const clause = (part: readonly EditorToken[]): Clause => ({
    sql: written(bytes, part),
    numbers: numbersIn(part),
  });
  const columns = new Map<string, Clause>();
  const indexes = new Map<string, Clause>();
  const projections = new Map<string, Clause>();
  const ttls = new Map<string, Clause>();
  const codecs = new Map<string, string>();
  let depth = 0;
  let start = 0;
  let list = 0;
  for (const [i, t] of tokens.entries()) {
    if (["(", "[", "{"].includes(t.text) && !depth++) start = i + 1;
    if ([")", "]", "}"].includes(t.text)) depth--;
    const end = !depth && t.text === ")";
    if (!end && !(depth === 1 && t.text === ",")) continue;
    const index = tokens[start]?.text === "INDEX";
    const projection = tokens[start]?.text === "PROJECTION";
    const [name, ...rest] = tokens.slice(
      start + Number(index || projection),
      i,
    );
    start = i + 1;
    if (name && projection)
      projections.set(name.text.replace(/^`([^]*)`$/, "$1"), {
        sql: oneLine(rest),
        numbers: numbersIn(rest),
      });
    else if (name && (index || name.text.startsWith("`")) && rest.length) {
      const key = name.text.replace(/^`([^]*)`$/, "$1");
      (index ? indexes : columns).set(key, clause(rest));
      const ttl = index ? undefined : columnTTL(rest);
      if (ttl) ttls.set(key, clause(rest.slice(...ttl)));
      const codec = index ? undefined : codecIn(rest);
      if (codec) codecs.set(key, clause(codec).sql);
    }
    if (end) {
      list = i + 1;
      break;
    }
  }
  const range = ttlRange(tokens, list);
  return {
    columns,
    indexes,
    projections,
    ttls,
    codecs,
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

export type Replacing =
  // Whether the table can hold rows that the first refresh deletes.
  | { readonly does: "create"; readonly deletes: boolean }
  // An append view can take the place of one that replaced its table.
  | { readonly does: "change" | "drop" | "append" };
export type ReplacedDictionary = {
  readonly users: readonly {
    readonly by: string;
    readonly attributes: ReadonlySet<string>;
  }[];
  readonly takes: boolean;
};
// What validation learns about the steps, by path.
export type Reviewed = {
  // Type changes that rewrite stored values.
  rewrites: ReadonlySet<string>;
  // Statements that can delete what is stored, because they set a TTL or a
  // setting of a Memory table, and whether the table can have older rows.
  expiring: ReadonlyMap<string, boolean>;
  // Statements on views with REFRESH, and whether the statement also runs the
  // query at once.
  refreshing: ReadonlyMap<string, boolean>;
  // Statements on views whose refresh replaces the TO table, and what they do.
  replacing: ReadonlyMap<string, Replacing>;
  // Statements on ordinary views, with what a new one reads.
  ordinary: ReadonlyMap<
    string,
    { readonly reads?: Reads; readonly replaces: boolean }
  >;
  // Statements that replace a dictionary, with what uses it at that point, and
  // whether the new definition takes something away from who uses the old one.
  replacedDictionaries: ReadonlyMap<string, ReplacedDictionary>;
  // Views that select * and so do not show the columns that a statement adds.
  unseen: ReadonlyMap<string, ReadonlySet<string>>;
  // Statements that are never sent: DROP … IF EXISTS of something that the
  // migrations before it do not have, and index or projection actions that change nothing.
  absent: ReadonlySet<string>;
  // Statements that give a table its first projection, so that DELETE FROM
  // fails, and whether something can already depend on it.
  undeletable: ReadonlyMap<string, boolean>;
  // The engine of the table that a statement changes, if its rows change only by
  // the rules of that engine. A TTL with GROUP BY combines rows in any engine.
  engines: ReadonlyMap<string, string>;
  // What else to say about a statement, as it depends on the table.
  notes: ReadonlyMap<string, readonly string[]>;
  // IF [NOT] EXISTS for a projection that makes the action do nothing, by path
  // and name.
  idle: ReadonlySet<string>;
};
// A name for a statement that somebody can copy.
export const quotedName = (name: string) =>
  /^[a-z_]\w*$/i.test(name) ? name : "`" + name.replace(/[`\\]/g, "\\$&") + "`";
export const idleKey = (path: string, name: string) => path + " " + name;

type Classified = Omit<ReturnType<typeof classifySingle>, "kind"> & {
  kind: Written["kind"];
  actions?: ReturnType<typeof classifySingle>[];
};
// One statement is approved as a whole, so its strictest action decides.
export function classify(
  step: Written,
  reviewed: Partial<Reviewed> = {},
): Classified {
  if (step.kind !== "alter") return classifySingle(step, reviewed);
  const actions = singleSteps([step]).map((s) => classifySingle(s, reviewed));
  const { kind, target, sql } = step;
  const strictest = <const T>(order: readonly T[], of: (a: Classified) => T) =>
    order.find((level) => actions.some((a) => of(a) === level))!;
  return {
    kind,
    target,
    sql,
    actions,
    compatibility: strictest(
      ["breaking", "behavioral", "additive"],
      (a) => a.compatibility,
    ),
    dataImpact: strictest(
      ["destructive", "rewrite", "none"],
      (a) => a.dataImpact,
    ),
    approval: actions.some((a) => a.approval),
  };
}
function classifySingle(
  step: SingleStep,
  {
    rewrites,
    expiring,
    refreshing,
    replacing,
    ordinary,
    replacedDictionaries,
    undeletable,
    absent,
  }: Partial<Reviewed>,
) {
  const rewrite = !!rewrites?.has(step.path);
  const { kind, target, sql } = step;
  const drops = !absent?.has(step.path);
  const created = replacing?.get(step.path);
  const requery =
    (step.kind === "ordinaryView" &&
      (ordinary?.get(step.path)?.replaces ?? !!step.replace)) ||
    (step.kind === "dictionary" &&
      (replacedDictionaries?.has(step.path) ?? !!step.replace));
  const destructive =
    (drops && (kind === "dropTable" || kind === "dropColumn")) ||
    // ClickHouse deletes what has expired as soon as the TTL changes.
    ((kind === "modifyTTL" || kind === "modifyColumnTTL") &&
      expiring?.get(step.path) !== false) ||
    (kind === "modifySetting" && !!expiring?.get(step.path)) ||
    // EMPTY only delays this until the first refresh.
    (created?.does === "create" && created.deletes);
  const behavioral =
    requery ||
    kind === "dropIndex" ||
    kind === "dropProjection" ||
    kind === "clearProjection" ||
    !!undeletable?.get(step.path) ||
    kind === "removeTTL" ||
    kind === "removeColumnTTL" ||
    kind === "modifySetting" ||
    kind === "resetSetting" ||
    kind === "modifyQuery" ||
    kind === "modifyRefresh" ||
    (kind === "modifyColumn" && !rewrite);
  const breaking =
    destructive ||
    rewrite ||
    kind === "renameTable" ||
    kind === "exchangeTables" ||
    kind === "renameColumn" ||
    (drops && (kind === "dropView" || kind === "dropDictionary"));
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
      (drops && (kind === "dropView" || kind === "dropDictionary")) ||
      requery ||
      kind === "modifyQuery" ||
      kind === "modifyRefresh" ||
      kind === "renameTable" ||
      kind === "exchangeTables" ||
      !!refreshing?.get(step.path) ||
      kind === "modifyColumn" ||
      // It can read the whole table and fill the disk.
      (drops && kind === "materializeProjection") ||
      !!undeletable?.get(step.path) ||
      // This deletes values that are older than it allows.
      !!expiring?.get(step.path),
  };
}

/** CREATE OR REPLACE, which gives the name to another object. */
export const mayReplace = (step: { kind: string }) =>
  /^(ordinaryView|dictionary)$/.test(step.kind) &&
  "replace" in step &&
  !!step.replace;

// These change the files of a projection and no definition.
export const changesParts = (kind: string) =>
  /^(materialize|clear)Projection$/.test(kind);

// These change a table or view in place. The attempt records which one, so recovery
// cannot accept a replacement that only has the same definition.
export const altersInPlace = (kind: string) =>
  /^(alter|renameTable|exchangeTables|modifyColumn|modifyCodec|commentColumn|modifyComment|modifyQuery|modifyRefresh|(add|drop)(Index|Projection)|(materialize|clear)Projection|(modify|remove)(Column)?TTL|(modify|reset)Setting)$/.test(
    kind,
  );
