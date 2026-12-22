import { AnalysisEngine } from "@clickbox/core";
import { loadModule } from "@clickbox/core/platform";
import { parseSql } from "@clickbox/core/parser";
import {
  definition,
  httpParameters,
  type Definition,
  type Fields,
} from "clickbox/sql";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { InvalidQuery } from "./index.ts";
import { inspectQuery } from "./query.ts";

const refuse = (cause: string) => new InvalidQuery({ cause });

interface TableName {
  database: string;
  name: string;
}
interface Node {
  type?: unknown;
  name?: unknown;
  name_parts?: string[];
  arguments?: { children?: unknown[] };
}
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null;

// ClickHouse runs a scalar, EXISTS or IN subquery to plan the statement, and
// reads real rows for it. This finds those, and the tables that are read.
export function sources(tree: unknown) {
  const tables = new Map<string, TableName>();
  const queries = new Set<string>();
  let runs: string | undefined;
  function visit(value: unknown, parent?: Node) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, parent);
      return;
    }
    if (!isNode(value)) return;
    if (
      value.type === "Subquery" &&
      parent?.type !== "WithElement" &&
      parent?.type !== "TableExpression"
    )
      runs ??= "a subquery outside FROM and WITH … AS (…)";
    if (value.type === "WithElement") queries.add(String(value.name));
    if (
      value.type === "Function" &&
      /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/i.test(String(value.name))
    ) {
      const set = value.arguments?.children?.[1];
      if (
        isNode(set) &&
        (set.type === "Identifier" || set.type === "TableIdentifier")
      )
        runs ??= "IN with a table, a WITH query or another name";
    }
    if (value.type === "TableIdentifier") {
      const [name = "", database = ""] = (
        value.name_parts ?? [String(value.name)]
      ).toReversed();
      tables.set(JSON.stringify([database, name]), { database, name });
    }
    for (const child of Object.values(value)) visit(child, value);
  }
  visit(tree);
  return { tables: [...tables.values()], queries, runs };
}

// JSON has no bigint, Date or map. The result is what an application passes.
function fromJson(type: Definition, value: unknown): unknown {
  if (value === null) return value;
  const [first, second] = type.children;
  switch (type.kind) {
    case "Nullable":
    case "LowCardinality":
      return fromJson(first!, value);
    case "Array":
      return Array.isArray(value)
        ? value.map((v) => fromJson(first!, v))
        : value;
    case "Tuple":
      if (Array.isArray(value))
        return value.map((v, i) =>
          type.children[i] ? fromJson(type.children[i], v) : v,
        );
      return typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, v]) => {
              const child = type.children[type.names.indexOf(key)];
              return [key, child ? fromJson(child, v) : v];
            }),
          )
        : value;
    case "Map":
      return typeof value === "object"
        ? (Array.isArray(value) ? value : Object.entries(value)).map(
            (pair: unknown) =>
              Array.isArray(pair) && pair.length === 2
                ? [fromJson(first!, pair[0]), fromJson(second!, pair[1])]
                : pair,
          )
        : value;
    default:
      // A larger number has already lost digits, so it stays invalid.
      return type.ts === "bigint" &&
        (Number.isSafeInteger(value) ||
          (typeof value === "string" && /^-?\d+$/.test(value)))
        ? BigInt(value as number | string)
        : value;
  }
}

const bind = Effect.fn("Explain.bind")(function* (
  params: Fields,
  values: Readonly<Record<string, unknown>>,
  samples: Readonly<Fields>,
) {
  const names = Object.keys(params);
  const unknown = Object.keys(values).filter((k) => !Object.hasOwn(params, k));
  if (unknown.length)
    return yield* refuse("The query has no parameter " + unknown.join(", "));
  // An empty or zero value would give counts for a query nobody runs.
  const missing = names.filter(
    (k) => !Object.hasOwn(values, k) && !Object.hasOwn(samples, k),
  );
  if (missing.length)
    return yield* refuse(
      "Missing a value for " +
        missing.join(", ") +
        ". Pass it with --params or CLICKBOX_SAMPLES.",
    );
  const given = names.filter((k) => Object.hasOwn(values, k));
  const bound = yield* loadModule(() =>
    httpParameters(
      Object.fromEntries(given.map((k) => [k, params[k]!])),
      Object.fromEntries(
        given.map((k) => [k, fromJson(definition(params[k]!), values[k])]),
      ),
    ),
  ).pipe(
    Effect.mapError(({ cause }) =>
      refuse(cause instanceof Error ? cause.message : "Invalid parameters"),
    ),
  );
  for (const key of names)
    if (!Object.hasOwn(bound, key)) bound[key] = samples[key];
  return bound;
});

const metadata = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      database: Schema.String,
      name: Schema.String,
      engine: Schema.String,
      rows: Schema.NullOr(Schema.String),
    }),
  ),
);
const serverRow = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({ version: Schema.String, database: Schema.String }),
  ]),
);
const planRow = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({ explain: Schema.fromJsonString(Schema.Unknown) }),
  ]),
);

const step = Schema.Struct({
  Type: Schema.String,
  Name: Schema.optional(Schema.String),
  Condition: Schema.optional(Schema.String),
  "Initial Parts": Schema.Number,
  "Selected Parts": Schema.Number,
  "Initial Granules": Schema.Number,
  "Selected Granules": Schema.Number,
});
const isRead = Schema.is(
  Schema.Struct({
    "Node Type": Schema.Literal("ReadFromMergeTree"),
    Description: Schema.String,
    Indexes: Schema.optional(Schema.Array(step)),
  }),
);

export interface Count {
  selected: number;
  total: number;
}
export interface Index {
  type: string;
  name?: string;
  condition?: string;
  parts: Count;
  granules: Count;
}
export interface Read {
  // Null if a projection is read and several tables could own it.
  table: string | null;
  projection: string | null;
  // Null when ClickHouse lists no indexes, such as for WHERE 0.
  parts: Count | null;
  granules: Count | null;
  // In the order that ClickHouse applies them.
  indexes: Index[];
}

// `names` maps the plan's database.table to the name to report.
export function reads(plan: unknown, names: ReadonlyMap<string, string>) {
  const found: Read[] = [];
  let invalid = false;
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (isRead(value)) {
      const { Description, Indexes = [] } = value;
      const indexes = Indexes.map((i) => ({
        type: i.Type,
        name: i.Name,
        condition: i.Condition,
        parts: { selected: i["Selected Parts"], total: i["Initial Parts"] },
        granules: {
          selected: i["Selected Granules"],
          total: i["Initial Granules"],
        },
      }));
      const first = indexes[0],
        last = indexes.at(-1);
      const table = names.get(Description) ?? null;
      const across = (key: "parts" | "granules") =>
        first && last
          ? { selected: last[key].selected, total: first[key].total }
          : null;
      found.push({
        table,
        // A read of a projection names only the projection.
        projection: table === null ? Description : null,
        parts: across("parts"),
        granules: across("granules"),
        indexes,
      });
    } else if (
      "Node Type" in value &&
      value["Node Type"] === "ReadFromMergeTree"
    )
      invalid = true;
    for (const child of Object.values(value)) visit(child);
  }
  visit(plan);
  if (invalid) return;
  const rest = [...names.values()].filter(
    (name) => !found.some((read) => read.table === name),
  );
  if (rest.length === 1)
    for (const read of found) read.table ??= rest[0] ?? null;
  return found;
}

const local =
  /^(?:(?:Replicated|Shared)?\w*MergeTree|Memory|Log|TinyLog|StripeLog)$/;

// Plans the query against the connected server. It never runs the query, or
// any part of it: whatever would be run for planning is refused.
export const explain = Effect.fn("Analyzer.explain")(function* (
  sql: string,
  values: Readonly<Record<string, unknown>>,
) {
  const db = yield* AnalysisEngine;
  const tree = yield* parseSql(sql);
  const statement = yield* Effect.try({
    try: () => inspectQuery(sql, tree, db.disabledFunctions),
    catch: (cause) => new InvalidQuery({ cause }),
  });
  if (statement.kind !== "query") return yield* refuse("Expected a SELECT");
  const found = sources(tree);
  if (found.runs)
    return yield* refuse(
      "Cannot explain " +
        found.runs +
        ". ClickHouse would run it on your data to plan the query.",
    );
  const params = yield* bind(statement.params, values, db.samples ?? {});
  const [server] = yield* serverRow(
    yield* db.rows(
      "SELECT version() AS version, currentDatabase() AS database",
      {},
    ),
  );
  const tables: { name: string; engine: string; rows: number | null }[] = [];
  const names = new Map<string, string>();
  for (const { database, name } of found.tables) {
    const [table] = yield* metadata(
      yield* db.rows(
        "SELECT database, name, engine, toString(total_rows) AS rows FROM system.tables WHERE database = {database:String} AND name = {name:String}",
        { database: database || server.database, name },
      ),
    );
    const label =
      database && database !== server.database ? database + "." + name : name;
    if (!table) {
      if (!database && found.queries.has(name)) continue;
      return yield* refuse("Unknown table " + label);
    }
    // A view or a remote table can hide a subquery that planning would run.
    if (!local.test(table.engine))
      return yield* refuse(
        `Cannot explain a query that reads ${label}, because its engine is ${table.engine}. Explain a query on the underlying table instead.`,
      );
    if (names.has(table.database + "." + table.name)) continue;
    names.set(table.database + "." + table.name, label);
    tables.push({
      name: label,
      engine: table.engine,
      rows: table.rows === null ? null : Number(table.rows),
    });
  }
  const [{ explain: plan }] = yield* planRow(
    yield* db.rows("EXPLAIN json = 1, indexes = 1\n" + statement.text, {}, () =>
      Promise.resolve(params),
    ),
  );
  const measured = reads(plan, names);
  if (!measured)
    return yield* refuse("This server's query plan has an unknown format");
  return { server, tables, reads: measured };
});
export type Explanation = Effect.Success<ReturnType<typeof explain>>;
