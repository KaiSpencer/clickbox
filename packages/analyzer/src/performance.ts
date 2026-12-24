import { DefinitionText, definitionText } from "@clickbox/core/exact";
import { AnalysisEngine } from "@clickbox/core";
import { comments, editorTokens, type EditorToken } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import {
  definition,
  hasEnum,
  type Definition,
  type Fields,
} from "clickbox/sql";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Catalog } from "./catalog.ts";
import { inspectQuery } from "./query.ts";
import { cursorScope, parameterEnd, type Span } from "./scope.ts";
import { settled } from "./settled.ts";

export interface TableKey {
  sorting: string;
  primary: string;
  // False when a plan for a placeholder row and sample values can miss the use
  // of an index: ClickHouse picks a projection by how many rows it saves, and
  // a key such as `position(name, 'x')` helps for one value only.
  settled: boolean;
}
export type Keys = ReadonlyMap<string, TableKey>;
const keyRows = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    sorting_key: DefinitionText,
    primary_key: DefinitionText,
    projected: Schema.Number,
    expressions: DefinitionText,
  }),
);
const comparison =
  /[=<>]|\b(?:has\w*|position\w*|startsWith|(?:not)?equals|(?:less|greater)(?:OrEquals)?|(?:not)?I?LIKE|(?:global)?(?:not)?(?:null)?IN)\b/i;
export const tableKeys = Effect.gen(function* () {
  const db = yield* AnalysisEngine;
  const rows = yield* db
    .rows(
      `SELECT name, ${definitionText("t.sorting_key")} AS sorting_key, ${definitionText("t.primary_key")} AS primary_key,
  toUInt8(name IN (SELECT table FROM system.projections WHERE database = currentDatabase())) AS projected,
  ${definitionText("concat(t.sorting_key, ' ', t.partition_key, ' ', ifNull(i.expressions, ''))")} AS expressions
FROM system.tables AS t
LEFT JOIN (SELECT table, arrayStringConcat(groupArray(expr), ' ') AS expressions FROM system.data_skipping_indices WHERE database = currentDatabase() GROUP BY table) AS i ON i.table = t.name
WHERE database = currentDatabase() AND t.sorting_key != ''`,
      {},
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(keyRows)));
  const keys: Keys = new Map(
    rows.map((t) => [
      t.name,
      {
        sorting: t.sorting_key,
        primary: t.primary_key,
        settled: !t.projected && !comparison.test(t.expressions),
      },
    ]),
  );
  return keys;
});

export interface ProbeTable {
  name: string;
  ddl: string;
  engine_full: string;
}
export const probeTables = Effect.gen(function* () {
  const db = yield* AnalysisEngine;
  const rows = yield* db.rows(
    `SELECT name, ${definitionText("create_table_query")} AS ddl, ${definitionText("t.engine_full")} AS engine_full FROM system.tables AS t WHERE database = currentDatabase() AND engine LIKE '%MergeTree'`,
    {},
  );
  return yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        ddl: DefinitionText,
        engine_full: DefinitionText,
      }),
    ),
  )(rows);
});

const ignored = (comment: string) =>
  /^(?:--|\/\*|#!?)\s*clickbox-ignore\s+sorting-key(?![\w-])/.test(comment);

const boundaries = new Set([
  "FROM",
  "GROUP",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "ORDER",
  "QUALIFY",
  "WINDOW",
]);

// A filter on the optional side of an outer join runs after it, so no key can
// help. CTEs and self-joins hide which side a column came from.
const outerJoin = (tokens: readonly EditorToken[]) =>
  tokens.some((token, join) => {
    if (token.text.toUpperCase() !== "JOIN") return false;
    for (let i = join - 1; tokens[i]?.word; i--) {
      const word = tokens[i]!.text.toUpperCase();
      if (/^(FULL|LEFT|RIGHT)$/.test(word)) return true;
      if (!/^(ALL|ANTI|ANY|ASOF|GLOBAL|OUTER|SEMI)$/.test(word)) return false;
    }
    return false;
  });

// `x` in `arrayExists(x -> x = 1, tags)`. It may share a column's name.
function lambdaNames(tokens: readonly EditorToken[]) {
  const names = new Set<string>();
  tokens.forEach((token, arrow) => {
    if (token.text !== "->") return;
    let i = arrow - 1;
    const add = (text = "") => names.add(text.replace(/^([`"])(.*)\1$/, "$2"));
    if (tokens[i]?.text !== ")") add(tokens[i]?.text);
    else while (i > 0 && tokens[--i]!.text !== "(") add(tokens[i]!.text);
  });
  return names;
}

// Tables with at least one column in a WHERE or PREWHERE, and where the first
// such column is. Only names that the editor can resolve count.
export const filteredTables = Effect.fn("Performance.filters")(function* (
  sql: string,
  tables: Catalog,
) {
  const tokens = yield* editorTokens(sql);
  const found = new Map<string, Span>();
  const seen = new Set<string>();
  const bound = lambdaNames(tokens);
  // Numbers each WHERE and PREWHERE. Zero is any other clause.
  let filters = 0,
    filter = 0;
  const enclosing: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.text === "{") {
      const end = parameterEnd(tokens, i + 1);
      if (end > 0) i = end;
      continue;
    }
    if (token.text === "(") enclosing.push(filter);
    if (token.text === ")") filter = enclosing.pop() ?? 0;
    if (!token.word) continue;
    const word = token.text.toUpperCase();
    const qualified = tokens[i - 1]?.text === ".";
    if (!qualified) {
      // `count() FILTER (WHERE ...)` chooses rows for one aggregate.
      if (
        word === "WHERE" &&
        tokens[i - 1]?.text === "(" &&
        tokens[i - 2]?.text.toUpperCase() === "FILTER"
      )
        continue;
      if (word === "WHERE" || word === "PREWHERE") {
        filter = ++filters;
        continue;
      }
      if (word === "SELECT" || boundaries.has(word)) {
        filter = 0;
        continue;
      }
    }
    const next = tokens[i + 1]?.text;
    if (!filter || next === "(" || next === ".") continue;
    // `a.b.c` can be a field of a tuple.
    if (qualified && tokens[i - 3]?.text === ".") continue;
    if (bound.has(tokens[qualified ? i - 2 : i]!.text)) continue;
    // The same name always resolves the same way within one clause.
    const key = [filter, qualified ? tokens[i - 2]?.text : "", token.text].join(
      " ",
    );
    if (seen.has(key)) continue;
    seen.add(key);
    const scope = yield* cursorScope(sql, token.begin, tables).pipe(
      // Keywords such as AND are words too, and cannot be replaced.
      Effect.orElseSucceed(() => undefined),
    );
    if (scope?.kind !== "column") continue;
    const field = scope.fields.get(scope.word);
    if (field?.uncertain) continue;
    const table = field?.column?.table;
    if (table !== undefined && !found.has(table)) found.set(table, scope.span);
  }
  return found;
});

// Differs from the default sample, so an optional filter that the default
// switches off is switched on here.
function alternative(type: Definition): string {
  const quoted = (child: Definition) =>
    child.ts.startsWith("string") || hasEnum(child)
      ? "'" + alternative(child) + "'"
      : alternative(child);
  switch (type.kind) {
    case "Nullable":
    case "LowCardinality":
      return alternative(type.children[0]!);
    case "Array":
      return "[" + quoted(type.children[0]!) + "]";
    case "Tuple":
      return "(" + type.children.map(quoted).join(",") + ")";
    case "Map":
      return type.sample;
    case "String":
      // Long enough, and with a whole word, for a skip index to use it.
      return "xxxx xxxx xxxx";
    case "Enum":
      // Only its names are valid. An index is most likely to use the longest.
      return type.names.reduce((a, b) => (b.length > a.length ? b : a));
    case "UUID":
      return "00000000-0000-4000-8000-000000000001";
    case "Date":
    case "Date32":
      return "2020-01-02";
    case "DateTime":
    case "DateTime64":
      return "2020-01-02 03:04:05";
    default:
      return "1";
  }
}

export interface ProbeQuery {
  sql: string;
  params: Fields;
}
// Every combination of a default and an alternative for each parameter.
const maximumParameters = 5;
function variants({ sql, params }: ProbeQuery): ProbeQuery[] {
  let bound: Fields[] = [{}];
  for (const [key, name] of Object.entries(params)) {
    const type = definition(name);
    bound = [type.sample, alternative(type)].flatMap((value) =>
      bound.map((others) => ({ ...others, [key]: value })),
    );
  }
  return bound.map((params) => ({ sql, params }));
}

const read = Schema.Struct({
  "Node Type": Schema.Literal("ReadFromMergeTree"),
  Description: Schema.String,
  "Read Type": Schema.optional(Schema.String),
  Indexes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        Type: Schema.String,
        Condition: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const isRead = Schema.is(read);
const otherReads = new Set([
  // Fetches the remaining columns for a read that is also in the plan.
  "LazilyReadFromMergeTree",
  "ReadFromMemoryStorage",
  "ReadFromPreparedSource",
  "ReadFromSystemNumbers",
  "ReadNothing",
]);

// ClickHouse lists no indexes for a filter that it knows is false, such as
// `IN []`. That is "empty".
export type KeyUse = "used" | "unused" | "empty" | "unknown";
// Granule counts describe a placeholder row, so only the conditions matter.
export function keyUse(plan: unknown): Map<string, KeyUse> {
  const tables = new Map<string, KeyUse>();
  // Another kind of read, such as one from a projection, does not name its
  // table, so it leaves every table in doubt.
  let certain = true;
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    const type = "Node Type" in value ? String(value["Node Type"]) : "";
    if (/Read/.test(type) && !otherReads.has(type))
      certain &&= isRead(value) && value.Description.includes(".");
    if (isRead(value)) {
      const table = value.Description.slice(value.Description.indexOf(".") + 1);
      const indexes = value.Indexes ?? [];
      // The first three are one index: 26.3 calls it MinMax, 26.4 calls it
      // Partition Min-Max, and later versions call it Min-Max.
      const plain = new Set([
        "MinMax",
        "Partition Min-Max",
        "Min-Max",
        "Partition",
        "PrimaryKey",
      ]);
      const helped =
        // Reading in key order lets LIMIT stop early.
        (value["Read Type"] ?? "Default") !== "Default" ||
        indexes.some(
          (i) =>
            // Servers keep these for every column by default. They can skip
            // whole parts for some values, whatever the key is.
            i.Type !== "Statistics" &&
            (!plain.has(i.Type) ||
              (i.Condition !== undefined && i.Condition !== "true")),
        );
      const use: KeyUse = helped
        ? "used"
        : indexes.some((i) => i.Type === "PrimaryKey" && i.Condition === "true")
          ? "unused"
          : value.Indexes
            ? "unknown"
            : "empty";
      const previous = tables.get(table);
      // Reads of one table cannot be told apart, so they must all agree.
      tables.set(
        table,
        previous === undefined || previous === use
          ? use
          : [previous, use].includes("used")
            ? "used"
            : "unknown",
      );
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(plan);
  return certain ? tables : new Map();
}

export interface PerformanceNote {
  code: "sorting-key";
  table: string;
  message: string;
  span: Span;
}

export interface PerformanceQuery extends ProbeQuery {
  // The original, which positions refer to. The other is what runs.
  source: string;
}
// The statement, if its text alone allows a note. This needs no schema.
export const performanceQuery = Effect.fn("Performance.query")(function* (
  sql: string,
) {
  const tokens = yield* editorTokens(sql);
  if (!tokens.some((t) => t.word && /^(?:PRE)?WHERE$/i.test(t.text))) return;
  if (outerJoin(tokens)) return;
  if ((yield* comments(sql)).some(ignored)) return;
  const tree = yield* parseSql(sql);
  const statement = yield* Effect.try(() => inspectQuery(sql, tree));
  if (statement.kind !== "query") return;
  // The caller picks the column, which can decide whether the key helps.
  if (Object.values(statement.params).includes("Identifier")) return;
  if (Object.keys(statement.params).length > maximumParameters) return;
  if (!settled(tree)) return;
  const query: PerformanceQuery = {
    source: sql,
    sql: statement.text,
    params: statement.params,
  };
  return query;
});

// Report a filter only when ClickHouse says that no index helps it. Anything
// the plan leaves open produces no note.
export const performanceNotes = Effect.fn("Performance.notes")(function* <E, R>(
  query: PerformanceQuery,
  tables: Catalog,
  keys: Keys,
  explain: (
    queries: ProbeQuery[],
  ) => Effect.Effect<readonly unknown[] | undefined, E, R>,
) {
  const notes: PerformanceNote[] = [];
  const filtered = [...(yield* filteredTables(query.source, tables))].filter(
    ([table]) => keys.get(table)?.primary && keys.get(table)?.settled,
  );
  if (!filtered.length) return notes;
  const plans = yield* explain(variants(query));
  if (!plans) return notes;
  const uses = plans.map(keyUse);
  for (const [table, span] of filtered) {
    const found = new Set(uses.map((use) => use.get(table)));
    // A plan that failed or read a projection has no entry for the table.
    if (!found.delete("unused")) continue;
    found.delete("empty");
    if (found.size) continue;
    const { primary, sorting } = keys.get(table)!;
    notes.push({
      code: "sorting-key",
      table,
      span,
      message:
        "This filter doesn't use the " +
        (primary === sorting ? "sorting" : "primary") +
        " key of " +
        table +
        " (" +
        primary +
        ").",
    });
  }
  return notes;
});
