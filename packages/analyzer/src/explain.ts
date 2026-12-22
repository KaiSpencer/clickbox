import { AnalysisEngine, isSchemaReason } from "@clickbox/core";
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
import { inspectQuery, inspectRead } from "./query.ts";

const refuse = (cause: string) => new InvalidQuery({ cause });

interface TableName {
  database: string;
  name: string;
  // Every use of the name is a WITH query.
  query: boolean;
}
interface Node {
  type?: unknown;
  name?: unknown;
  name_parts?: string[];
  arguments?: { children?: unknown[] };
  with?: { children?: unknown[] };
  recursive_with?: boolean;
  func_name?: unknown;
  list_of_selects?: { children?: unknown[] };
}
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null;

const named = (select: unknown) =>
  (isNode(select) ? (select.with?.children ?? []) : []).flatMap((child) =>
    isNode(child) && child.type === "WithElement" ? [String(child.name)] : [],
  );

// ClickHouse runs a scalar, EXISTS or IN subquery to plan the statement, and
// reads real rows for it. This finds those, and the tables that are read.
export function sources(tree: unknown) {
  const tables = new Map<string, TableName>();
  // `* APPLY(name)` calls a function without a Function node.
  const applied = new Set<string>();
  let runs: string | undefined,
    recursive = false;
  function visit(value: unknown, scope: ReadonlySet<string>, parent?: Node) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, scope, parent);
      return;
    }
    if (!isNode(value)) return;
    if (
      value.type === "Subquery" &&
      parent?.type !== "WithElement" &&
      parent?.type !== "TableExpression"
    )
      runs ??= "a subquery outside FROM and WITH … AS (…)";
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
    if (typeof value.func_name === "string") applied.add(value.func_name);
    if (value.type === "TableIdentifier") {
      const [name = "", database = ""] = (
        value.name_parts ?? [String(value.name)]
      ).toReversed();
      const key = JSON.stringify([database, name]);
      const query = !database && scope.has(name);
      tables.set(key, {
        database,
        name,
        query: query && (tables.get(key)?.query ?? true),
      });
    }
    let inner = scope;
    // The first branch of a union names queries for the others too.
    const names = named(value.list_of_selects?.children?.[0] ?? value);
    if (names.length) inner = new Set([...scope, ...names]);
    // Inside its own query, the name means the table, unless it is recursive.
    if (value.type === "WithElement" && !recursive)
      inner = new Set([...scope].filter((name) => name !== String(value.name)));
    const outer = recursive;
    if (value.type === "SelectQuery") recursive = !!value.recursive_with;
    for (const child of Object.values(value)) visit(child, inner, value);
    recursive = outer;
  }
  visit(tree, new Set());
  return { tables: [...tables.values()], applied, runs };
}

// A user-defined function can hide an IN over a table. Analysis refuses those
// in ordinary calls, and this covers APPLY in the same way.
const inspectApplied = (
  names: ReadonlySet<string>,
  disabled?: ReadonlySet<string>,
) =>
  Effect.try({
    try: () => {
      for (const name of names)
        inspectRead({ type: "Function", name }, {}, disabled);
    },
    catch: (cause) => new InvalidQuery({ cause }),
  });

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

// Samples are ClickHouse text. This reads the types whose text is one plain
// value, so they are checked like any other and nothing wraps or truncates.
function fromText(type: Definition, text: string): unknown {
  switch (type.kind) {
    case "Nullable":
      return text === "\\N" ? null : fromText(type.children[0]!, text);
    case "LowCardinality":
      return fromText(type.children[0]!, text);
    case "DateTime":
    case "DateTime64": {
      const [, date, time, fraction = ""] =
        /^(\S+) ([\d:]+)(?:\.(\d+))?$/.exec(text) ?? [];
      if (!date || !time || fraction.length > (type.scale ?? 0)) return text;
      return (
        `${date}T${time}` +
        (type.scale ? "." + fraction.padEnd(type.scale, "0") : "") +
        "Z"
      );
    }
  }
  if (type.children.length) return undefined;
  if (type.ts === "boolean")
    return /^(?:true|1)$/.test(text)
      ? true
      : /^(?:false|0)$/.test(text)
        ? false
        : text;
  // Number() could round other text to a different integer.
  if (/^U?Int/.test(type.kind) && !/^-?\d+$/.test(text)) return text;
  if (type.ts === "number" && /^[-+]?[\d.]+(?:e[-+]?\d+)?$/i.test(text))
    return Number(text);
  return fromJson(type, text);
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
  const given: Record<string, unknown> = Object.create(null);
  for (const key of names) {
    const type = definition(params[key]!);
    if (Object.hasOwn(values, key)) given[key] = fromJson(type, values[key]);
    else given[key] = fromText(type, samples[key]!);
    if (given[key] === undefined)
      return yield* refuse(
        `Pass ${key} with --params. A sample cannot give a value for ${params[key]!}.`,
      );
  }
  return yield* loadModule(() => httpParameters(params, given)).pipe(
    Effect.mapError(({ cause }) =>
      refuse(cause instanceof Error ? cause.message : "Invalid parameters"),
    ),
  );
});

const metadata = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      database: Schema.String,
      name: Schema.String,
      engine: Schema.String,
      rows: Schema.NullOr(Schema.String),
      ddl: Schema.String,
    }),
  ),
);
const aliases = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ name: Schema.String, expression: Schema.String }),
  ),
);
const definitionTree = Schema.decodeUnknownEffect(
  Schema.Struct({
    columns_list: Schema.Struct({
      projections: Schema.optional(
        Schema.Struct({
          children: Schema.Array(Schema.Struct({ name: Schema.String })),
        }),
      ),
    }),
  }),
);
// From the table's definition, because system.projections needs a grant of its
// own. A newer server can use syntax that the parser does not know.
const projections = (ddl: string) =>
  parseSql(ddl).pipe(
    Effect.flatMap(definitionTree),
    Effect.map(({ columns_list }) =>
      (columns_list.projections?.children ?? []).map(({ name }) => name),
    ),
    Effect.orElseSucceed(() => (/\bPROJECTION\b/i.test(ddl) ? undefined : [])),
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
  // Null if several tables have a projection of that name.
  table: string | null;
  projection: string | null;
  // Null when ClickHouse lists no indexes, such as for WHERE 0.
  parts: Count | null;
  granules: Count | null;
  // In the order that ClickHouse applies them.
  indexes: Index[];
}

// Steps that read something without granules, or that belong to another read.
const others = new Set([
  "LazilyReadFromMergeTree",
  "ReadFromMemoryStorage",
  "ReadFromPreparedSource",
  "ReadFromStorage",
  "ReadFromStorageLog",
  "ReadFromSystemNumbers",
  "ReadFromSystemOne",
  "ReadNothing",
]);

// `names` maps the plan's database.table to the name to report, and `owners`
// maps a projection to the only table that can own it. A step that is not known
// could hide a read, so it fails and is never left out.
export function reads(
  plan: unknown,
  names: ReadonlyMap<string, string>,
  owners: ReadonlyMap<string, string> = new Map(),
): { reads: Read[] } | { unknown: string } {
  const found: Read[] = [];
  let unknown: string | undefined,
    steps = 0;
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
      const table = names.get(Description);
      const across = (key: "parts" | "granules") =>
        first && last
          ? { selected: last[key].selected, total: first[key].total }
          : null;
      found.push({
        table: table ?? owners.get(Description) ?? null,
        // A read of a projection names only the projection.
        projection: table === undefined ? Description : null,
        parts: across("parts"),
        granules: across("granules"),
        indexes,
      });
      steps++;
    } else if ("Node Type" in value) {
      const type = String(value["Node Type"]);
      // The steps below another one are visited too, so only the last step can
      // hide a read.
      const last =
        !("Plans" in value) ||
        !Array.isArray(value.Plans) ||
        !value.Plans.length;
      if ((last || type.includes("Read")) && !others.has(type))
        unknown ??= type;
      steps++;
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(plan);
  if (!steps) unknown = "no steps";
  return unknown === undefined ? { reads: found } : { unknown };
}

const escaped = (name: string) =>
  "`" + name.replaceAll("\\", "\\\\").replaceAll("`", "\\`") + "`";
const quoted = (name: string) =>
  /^[a-z_]\w*$/i.test(name) ? name : escaped(name);

// These mean that the server could not plan the query, whatever it says.
const unavailable =
  /^(?:ACCESS_DENIED|AUTHENTICATION_FAILED|MEMORY_LIMIT_EXCEEDED|QUERY_WAS_CANCELLED|READONLY|SETTING_CONSTRAINT_VIOLATION|TIMEOUT_EXCEEDED|TOO_MANY_\w+|UNKNOWN_SETTING)$/;

// A computed column can hold an IN over another table, which planning runs. A
// user-defined function in one can hide the same.
const checkAliases = Effect.fn("Explain.aliases")(function* (
  database: string,
  table: string,
  label: string,
) {
  const db = yield* AnalysisEngine;
  const columns = yield* aliases(
    yield* db.rows(
      "SELECT name, default_expression AS expression FROM system.columns WHERE database = {database:String} AND table = {table:String} AND default_kind = 'ALIAS'",
      { database, table },
    ),
  );
  for (const { name, expression } of columns) {
    const safe = yield* parseSql("SELECT " + expression).pipe(
      Effect.map((tree) => {
        inspectRead(tree, {}, db.disabledFunctions);
        const { runs, tables, applied } = sources(tree);
        return !runs && !tables.length && !applied.size;
      }),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    if (!safe)
      return yield* refuse(
        `Cannot explain a query that reads ${label}, because planning could run the expression of its ALIAS column ${quoted(name)}`,
      );
  }
});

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
  yield* inspectApplied(found.applied, db.disabledFunctions);
  const params = yield* bind(statement.params, values, db.samples ?? {});
  const [server] = yield* serverRow(
    yield* db.rows(
      "SELECT version() AS version, currentDatabase() AS database",
      {},
    ),
  );
  const tables: { name: string; engine: string; rows: number | null }[] = [];
  const names = new Map<string, string>();
  // Existing tables that share a name with a WITH query, which hides them.
  const hidden = new Set<string>();
  const seen = new Set<string>();
  const declarations = new Map<string, readonly string[]>();
  for (const { database, name, query } of found.tables) {
    const [table] = yield* metadata(
      yield* db.rows(
        "SELECT database, name, engine, toString(total_rows) AS rows, create_table_query AS ddl FROM system.tables WHERE database = {database:String} AND name = {name:String}",
        { database: database || server.database, name },
      ),
    );
    const label =
      (database && database !== server.database ? quoted(database) + "." : "") +
      quoted(name);
    if (!table) {
      if (query) continue;
      // system.tables leaves out what the account may not read. This fails
      // with ACCESS_DENIED for that.
      yield* db.rows(
        "EXISTS TABLE " +
          escaped(database || server.database) +
          "." +
          escaped(name),
        {},
      );
      return yield* refuse("Unknown table " + label);
    }
    // A view or a remote table can hide a subquery that planning would run.
    if (!local.test(table.engine))
      return yield* refuse(
        `Cannot explain a query that reads ${label}, because its engine is ${table.engine}. Explain a query on the underlying table instead.`,
      );
    yield* checkAliases(table.database, table.name, label);
    // `events` and `app.events` can be one table.
    const identity = JSON.stringify([table.database, table.name]);
    if (seen.has(identity)) {
      if (!query) hidden.delete(label);
      continue;
    }
    seen.add(identity);
    const key = table.database + "." + table.name;
    if (names.has(key))
      return yield* refuse(
        `Cannot tell ${names.get(key)} and ${label} apart in a query plan. Explain them separately.`,
      );
    names.set(key, label);
    const declared = yield* projections(table.ddl);
    if (!declared)
      return yield* refuse(
        `Cannot read the projections of ${label} from its definition`,
      );
    declarations.set(label, declared);
    if (query) hidden.add(label);
    tables.push({
      name: label,
      engine: table.engine,
      rows: table.rows === null ? null : Number(table.rows),
    });
  }
  // A plan names only the projection that it reads, in place of the table.
  const owners = new Map<string, string[]>();
  for (const [label, declared] of declarations) {
    if (hidden.has(label)) continue;
    for (const name of declared) {
      if (names.has(name))
        return yield* refuse(
          `Cannot tell ${names.get(name)} and the projection ${quoted(name)} of ${label} apart in a query plan`,
        );
      owners.set(name, [...(owners.get(name) ?? []), label]);
    }
  }
  const [{ explain: plan }] = yield* planRow(
    yield* db
      .rows("EXPLAIN json = 1, indexes = 1\n" + statement.text, {}, () =>
        Promise.resolve(params),
      )
      .pipe(
        // The server answered before, so this is about the query.
        Effect.mapError((error) =>
          error.reason &&
          !isSchemaReason(error.reason) &&
          !unavailable.test(error.reason)
            ? refuse(error.reason)
            : error,
        ),
      ),
  );
  const measured = reads(
    plan,
    names,
    new Map(
      [...owners].flatMap(([name, [first, ...rest]]) =>
        first && !rest.length ? [[name, first]] : [],
      ),
    ),
  );
  if ("unknown" in measured)
    return yield* refuse(
      `Cannot measure this query, because its plan contains ${measured.unknown}`,
    );
  return {
    server,
    tables: tables.filter(
      (t) =>
        !hidden.has(t.name) || measured.reads.some((r) => r.table === t.name),
    ),
    reads: measured.reads,
  };
});
export type Explanation = Effect.Success<ReturnType<typeof explain>>;
