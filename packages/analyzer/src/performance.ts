import { AnalysisEngine } from "@clickbox/core";
import { comments, editorTokens, type EditorToken } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import { definition, type Definition, type Fields } from "clickbox/sql";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Catalog } from "./catalog.ts";
import { inspectQuery } from "./query.ts";
import { cursorScope, parameterEnd, type Span } from "./scope.ts";

export interface TableKey {
  sorting: string;
  primary: string;
}
export type Keys = ReadonlyMap<string, TableKey>;
const keyRows = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    sorting_key: Schema.String,
    primary_key: Schema.String,
  }),
);
export const tableKeys = Effect.gen(function* () {
  const db = yield* AnalysisEngine;
  const rows = yield* db
    .rows(
      "SELECT name, sorting_key, primary_key FROM system.tables WHERE database = currentDatabase() AND sorting_key != ''",
      {},
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(keyRows)));
  const keys: Keys = new Map(
    rows.map((t) => [
      t.name,
      { sorting: t.sorting_key, primary: t.primary_key },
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
    "SELECT name, create_table_query AS ddl, engine_full FROM system.tables WHERE database = currentDatabase() AND engine LIKE '%MergeTree'",
    {},
  );
  return yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        ddl: Schema.String,
        engine_full: Schema.String,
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

interface Clause {
  // Numbers each WHERE and PREWHERE. Zero is any other clause.
  filter: number;
  source?: string;
  outer?: "left" | "other";
}
function outerJoin(tokens: readonly EditorToken[], join: number) {
  for (let i = join - 1; tokens[i]?.word; i--) {
    const word = tokens[i]!.text.toUpperCase();
    if (word === "LEFT") return "left";
    if (word === "RIGHT" || word === "FULL") return "other";
    if (!/^(ALL|ANTI|ANY|ASOF|GLOBAL|OUTER|SEMI)$/.test(word)) return;
  }
}

// Tables with at least one column in a WHERE or PREWHERE, and where the first
// such column is. Only names that the editor can resolve count. A filter on
// the optional side of an outer join runs after the join, so no key can help.
export const filteredTables = Effect.fn("Performance.filters")(function* (
  sql: string,
  tables: Catalog,
) {
  const tokens = yield* editorTokens(sql);
  const found = new Map<string, Span>();
  const seen = new Set<string>();
  let filters = 0;
  let clause: Clause = { filter: 0 };
  const enclosing: Clause[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.text === "{") {
      const end = parameterEnd(tokens, i + 1);
      if (end > 0) i = end;
      continue;
    }
    if (token.text === "(") {
      enclosing.push(clause);
      clause = { ...clause };
    }
    if (token.text === ")") clause = enclosing.pop() ?? { filter: 0 };
    if (!token.word) continue;
    const word = token.text.toUpperCase();
    const qualified = tokens[i - 1]?.text === ".";
    if (!qualified) {
      if (word === "WHERE" || word === "PREWHERE") {
        clause.filter = ++filters;
        continue;
      }
      if (word === "SELECT") {
        clause = { filter: 0 };
        continue;
      }
      if (boundaries.has(word)) {
        clause.filter = 0;
        if (word === "FROM") clause.source = tokens[i + 1]?.text;
        continue;
      }
      if (word === "JOIN") {
        const outer = outerJoin(tokens, i);
        if (outer) clause.outer = clause.outer === "other" ? "other" : outer;
        continue;
      }
    }
    const next = tokens[i + 1]?.text;
    if (!clause.filter || next === "(" || next === ".") continue;
    // The same name always resolves the same way within one clause.
    const key = [
      clause.filter,
      qualified ? tokens[i - 2]?.text : "",
      token.text,
    ].join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    const scope = yield* cursorScope(sql, token.begin, tables).pipe(
      // Keywords such as AND are words too, and cannot be replaced.
      Effect.orElseSucceed(() => undefined),
    );
    if (scope?.kind !== "column") continue;
    const table = scope.fields.get(scope.word)?.column?.table;
    if (table === undefined || found.has(table)) continue;
    if (clause.outer === "other") continue;
    if (clause.outer === "left" && clause.source !== table) continue;
    found.set(table, scope.span);
  }
  return found;
});

// Differs from the default sample, so an optional filter that the default
// switches off is switched on here.
function alternative(type: Definition): string {
  const quoted = (child: Definition) =>
    child.ts.startsWith("string")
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
      return "x";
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
// An alternative comes last. It decides whether a filter is unused.
function variants(text: string, params: Fields) {
  const names = Object.keys(params);
  const bind = (value: (key: string) => string) => ({
    sql: text,
    params: Object.fromEntries(names.map((key) => [key, value(key)])),
  });
  return names.length
    ? [
        bind((key) => definition(params[key]!).sample),
        bind((key) => alternative(definition(params[key]!))),
      ]
    : [{ sql: text, params: {} }];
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

export type KeyUse = "used" | "unused" | "unknown";
// Granule counts describe a placeholder row, so only the conditions matter.
export function keyUse(plan: unknown): Map<string, KeyUse> {
  const tables = new Map<string, KeyUse>();
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (isRead(value)) {
      const table = value.Description.slice(value.Description.indexOf(".") + 1);
      const indexes = value.Indexes ?? [];
      const plain = new Set(["Min-Max", "Partition", "PrimaryKey"]);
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
          : "unknown";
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
  return tables;
}

export interface PerformanceNote {
  code: "sorting-key";
  table: string;
  message: string;
  span: Span;
}

// Report a filter only when ClickHouse says that no index helps it. Anything
// the plan leaves open produces no note.
export const performanceNotes = Effect.fn("Performance.notes")(function* <E, R>(
  sql: string,
  tables: Catalog,
  keys: Keys,
  explain: (
    queries: ProbeQuery[],
  ) => Effect.Effect<readonly unknown[] | undefined, E, R>,
) {
  const notes: PerformanceNote[] = [];
  if ((yield* comments(sql)).some(ignored)) return notes;
  const filtered = [...(yield* filteredTables(sql, tables))].filter(
    ([table]) => keys.get(table)?.primary,
  );
  if (!filtered.length) return notes;
  const tree = yield* parseSql(sql);
  const statement = yield* Effect.try(() => inspectQuery(sql, tree));
  if (statement.kind !== "query") return notes;
  // The caller picks the column, which can decide whether the key helps.
  if (Object.values(statement.params).includes("Identifier")) return notes;
  const plans = yield* explain(variants(statement.text, statement.params));
  if (!plans?.length) return notes;
  const uses = plans.map(keyUse);
  for (const [table, span] of filtered) {
    if (uses.at(-1)!.get(table) !== "unused") continue;
    if (uses.some((use) => use.get(table) === "used")) continue;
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
