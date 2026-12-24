import { takenAway } from "@clickbox/core/dictionary";
import { lookups } from "@clickbox/core/functions";
import { waitSettings, type EditorToken } from "@clickbox/core/lexer";
import { hasBytes, parseExact } from "@clickbox/core/exact";
import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import {
  definedViews,
  invoker,
  misreadView,
  ordinaryParts,
} from "./definition.ts";
import {
  leavesOut,
  materializedNote,
  materializedRuns,
  securityNote,
  securityProblem,
} from "./view-security.ts";
import * as Schema from "effect/Schema";
import { InvalidMigration } from "./changes.ts";
import type {
  OrdinaryStep,
  SecurityNote,
  ReplacedDictionary,
  Replacing,
  Reviewed,
} from "./model.ts";
import { plainSteps, replicatedState } from "./replicated.ts";
import type { MigrationSteps } from "./source.ts";
import {
  defaultExpressions,
  describe,
  editorTokens,
  exchange,
  type SingleStep,
  singleSteps,
  integer,
  literal,
  batchKey,
  changesParts,
  idleKey,
  quotedName,
  widening,
} from "./model.ts";
import { defaultMisfit, readLiteral } from "./literals.ts";
import {
  columnsIn,
  declaredColumns,
  breaksView,
  readsOnly,
  renameBreaksView,
  startsWriting,
  aliases,
  assignedSettings,
  alteredSettings,
  deleteMode,
  mergeMode,
  projectionClause,
  computedFrom,
  storedSources,
  storedUses,
  type Wildcard,
  columnUses,
  indexClause,
  tableTTL,
  keyColumns,
  names,
  outside,
  queryReads,
  trigger,
  type ColumnUse,
  type Reads,
  type ViewFacts,
  dictionaryUses,
  type DictionaryUses,
} from "./facts.ts";
import {
  alterClauses,
  createClauses,
  ordinaryClauses,
  storedClauses,
  syntaxError,
  viewClauses,
} from "./rejection.ts";
import { creates } from "./objects.ts";
const declaration = Schema.Struct({
  type: Schema.Literal("ColumnDeclaration"),
  name: Schema.String,
  data_type: Schema.optional(
    Schema.Struct({ name: Schema.optional(Schema.String) }),
  ),
  null_modifier: Schema.optional(Schema.Boolean),
  default_specifier: Schema.optional(Schema.String),
  ttl: Schema.optional(Schema.Unknown),
});
// This is an admission policy for trusted projects, not a SQL sandbox.
// Inspect the upstream AST but always send the original statement to chDB.
// The parser's tree is text, which shows all these bytes as one character.
const alike = (sql: string) =>
  /\\x[89a-f][0-9a-f]|\uFFFD/i.test(sql)
    ? ", or one whose name differs only in bytes that are not UTF-8. Clickbox cannot tell these names apart."
    : ".";

export const engines = [
  "MergeTree",
  "Memory",
  "ReplacingMergeTree",
  "SummingMergeTree",
  "AggregatingMergeTree",
  "CollapsingMergeTree",
  "VersionedCollapsingMergeTree",
] as const;
// The shape of a CREATE TABLE. createClauses then refuses, by name, anything
// inside it that has not been reviewed.
const tableShape = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    if_not_exists: Schema.Boolean,
    is_dictionary: Schema.Literal(false),
    is_ordinary_view: Schema.Literal(false),
    is_materialized_view: Schema.Literal(false),
    is_time_series_table: Schema.Literal(false),
    select: Schema.optional(Schema.Never),
    storage: Schema.Struct({
      engine: Schema.Struct({ name: Schema.Literals(engines) }),
    }),
    columns_list: Schema.Struct({
      columns: Schema.Struct({
        children: Schema.Array(declaration),
      }),
    }),
  }),
);

const actionList = Schema.is(
  Schema.Struct({
    command_list: Schema.Struct({ children: Schema.Array(Schema.Unknown) }),
  }),
);
const alterIndex = Schema.is(
  Schema.Struct({
    type: Schema.Literal("AlterQuery"),
    table: Schema.String,
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Union([
          Schema.Struct({
            command_type: Schema.Literal("ADD_INDEX"),
            if_not_exists: Schema.Boolean,
            index_decl: Schema.Struct({ name: Schema.String }),
          }),
          Schema.Struct({
            command_type: Schema.Literal("DROP_INDEX"),
            clear_index: Schema.Literal(false),
            if_exists: Schema.Boolean,
            index: Schema.Struct({ name: Schema.String }),
          }),
        ]),
      ]),
    }),
  }),
);
const alterProjection = Schema.is(
  Schema.Struct({
    type: Schema.Literal("AlterQuery"),
    table: Schema.String,
    settings_ast: Schema.optional(
      Schema.Struct({
        changes: Schema.Array(
          Schema.Struct({ value: Schema.Struct({ value: Schema.Unknown }) }),
        ),
      }),
    ),
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Union([
          Schema.Struct({
            command_type: Schema.Literal("ADD_PROJECTION"),
            if_not_exists: Schema.Boolean,
            projection_decl: Schema.Struct({ name: Schema.String }),
            // The name after AFTER.
            projection: Schema.optional(Schema.Struct({ name: Schema.String })),
          }),
          Schema.Struct({
            command_type: Schema.Literals([
              "DROP_PROJECTION",
              "MATERIALIZE_PROJECTION",
            ]),
            clear_projection: Schema.Boolean,
            if_exists: Schema.Boolean,
            projection: Schema.Struct({ name: Schema.String }),
            partition: Schema.optional(Schema.Unknown),
          }),
        ]),
      ]),
    }),
  }),
);
const alterTTL = Schema.is(
  Schema.Struct({
    type: Schema.Literal("AlterQuery"),
    table: Schema.String,
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          command_type: Schema.Literals([
            "MODIFY_TTL",
            "REMOVE_TTL",
            "MODIFY_COLUMN",
          ]),
          ttl: Schema.optional(Schema.Unknown),
          col_decl: Schema.optional(
            Schema.Struct({
              name: Schema.String,
              ttl: Schema.optional(Schema.Unknown),
            }),
          ),
        }),
      ]),
    }),
  }),
);
const alterSettings = Schema.is(
  Schema.Struct({
    type: Schema.Literal("AlterQuery"),
    table: Schema.String,
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          command_type: Schema.Literals(["MODIFY_SETTING", "RESET_SETTING"]),
        }),
      ]),
    }),
  }),
);
const alterColumn = Schema.is(
  Schema.Struct({
    type: Schema.Literal("AlterQuery"),
    table: Schema.String,
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          command_type: Schema.Literals([
            "MODIFY_COLUMN",
            "COMMENT_COLUMN",
            "MODIFY_COMMENT",
          ]),
        }),
      ]),
    }),
  }),
);
// Names are compared with every byte, but columns are text everywhere.
const usesOf = (text: unknown, exact: unknown): readonly ColumnUse[] => {
  const named = columnUses(exact);
  return columnUses(text).map((use, i) => ({
    ...use,
    clause: named[i]!.clause,
  }));
};
// What an action adds, as part of a table.
const declared = (command: object) => ({
  columns_list: {
    ...("index_decl" in command && {
      indices: { children: [command.index_decl] },
    }),
    ...("projection_decl" in command && {
      projections: { children: [command.projection_decl] },
    }),
  },
});
const projectionsOf = (uses: readonly ColumnUse[]) =>
  uses
    .filter((use) => use.projection)
    .map((use) => use.clause.slice(projectionClause("").length));
const refusesDelete = (modes: ReadonlyMap<string, string>) =>
  (modes.get(deleteMode) ?? "throw") === "throw";
export const noDelete = (table: string) =>
  `DELETE FROM ${table} fails while the table has a projection. To allow it, run ALTER TABLE ${table} MODIFY SETTING ${deleteMode} = 'rebuild', or 'drop' to lose the projection in the parts that it changes.`;
export const wrongProjections = `With ${mergeMode} = 'ignore', a projection can keep rows that a merge removes from the table, and queries that read it then return wrong results.`;
// Approval tokens depend on this key. In a generated migration each statement
// has its own, so a table never counts as new there.
const migration = (path: string) => path.split("/")[0]!;
const localName = (name: string) =>
  /^[a-z_]\w*$/i.test(name) && name !== "_clickbox_migrations";

const addColumn = Schema.is(
  Schema.Struct({
    type: Schema.Literal("AlterQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          command_type: Schema.Literal("ADD_COLUMN"),
          if_not_exists: Schema.Boolean,
          first: Schema.optional(Schema.Boolean),
          column: Schema.optional(Schema.Struct({ name: Schema.String })),
          col_decl: declaration,
        }),
      ]),
    }),
  }),
);

const outputs = Schema.Struct({
  type: Schema.Literal("SelectQuery"),
  select: Schema.Struct({
    children: Schema.Array(
      Schema.Struct({
        name: Schema.optional(Schema.String),
        alias: Schema.optional(Schema.String),
        type: Schema.String,
      }),
    ),
  }),
});
const security = Schema.Struct({
  type: Schema.Literal("SQLSecurity"),
  security_type: Schema.Literals(["DEFINER", "NONE"]),
  definer: Schema.optional(
    Schema.Struct({
      type: Schema.Literal("UserNameWithHost"),
      username: Schema.Struct({
        type: Schema.Literal("Identifier"),
        name: Schema.String,
      }),
      host_pattern: Schema.optional(Schema.Never),
    }),
  ),
});
// The shape of a view that writes to a table. viewClauses then refuses, by name,
// anything inside it that has not been reviewed.
const writingView = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    is_materialized_view: Schema.Literal(true),
    is_populate: Schema.Literal(false),
    is_create_empty: Schema.Boolean,
    refresh_strategy: Schema.optional(
      Schema.Struct({
        type: Schema.Literal("RefreshStrategy"),
        append: Schema.optional(Schema.Boolean),
        dependencies: Schema.optional(
          Schema.Struct({
            children: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        ),
      }),
    ),
    sql_security: Schema.optional(security),
    targets: Schema.Struct({
      targets: Schema.Tuple([
        Schema.Struct({
          kind: Schema.Literal("To"),
          table_database: Schema.Literal(""),
          table_name: Schema.String,
        }),
      ]),
    }),
    select: Schema.Struct({
      list_of_selects: Schema.Struct({
        children: Schema.Tuple([outputs]),
      }),
    }),
  }),
);

// The same for a view that keeps its rows in a hidden table, and storedClauses.
const storedView = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    is_materialized_view: Schema.Literal(true),
    is_populate: Schema.Literal(false),
    is_create_empty: Schema.Literal(false),
    refresh_strategy: Schema.optional(Schema.Never),
    sql_security: Schema.optional(security),
    columns_list: Schema.Struct({
      columns: Schema.Struct({ children: Schema.Array(declaration) }),
    }),
    targets: Schema.Struct({
      targets: Schema.Tuple([
        Schema.Struct({
          kind: Schema.Literal("To"),
          table_name: Schema.optional(Schema.Literal("")),
          inner_engine: Schema.Struct({
            engine: Schema.Struct({ name: Schema.Literals(engines) }),
          }),
        }),
      ]),
    }),
    select: Schema.Struct({
      list_of_selects: Schema.Struct({
        children: Schema.Tuple([outputs]),
      }),
    }),
  }),
);
const outsideDatabase = (external: string) =>
  "Migrations cannot reach outside their database: " + external + ".";
const keepsRows = (view: string) =>
  `${view} is a materialized view that keeps its own rows. Clickbox can read it, check it for drift and drop it with its rows, but not change it.`;

// The same for a view that stores nothing, and ordinaryClauses.
const ordinaryView = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    is_ordinary_view: Schema.Literal(true),
    select: Schema.Struct({ type: Schema.Literal("SelectWithUnionQuery") }),
  }),
);

const refusedTable = (ast: unknown) => unsupported(createClauses(ast, engines));
const refusedAlter = (ast: unknown) => unsupported(alterClauses(ast));
const refusedView = (ast: unknown) => unsupported(viewClauses(ast, localName));
const refusedStored = (ast: unknown) =>
  unsupported(storedClauses(ast, engines, localName));
const refusedOrdinary = (ast: unknown) =>
  unsupported(ordinaryClauses(ast, localName));
// An empty list falls back to the general description of supported SQL.
const unsupported = (clauses: string) =>
  clauses ? "Not supported: " + clauses + "." : false;

const dependentView = (
  path: string,
  view: string,
  stored: ReadonlySet<string>,
) =>
  new InvalidMigration({
    path,
    reason: stored.has(view)
      ? `${view} reads this and would fail or store something else afterwards. ${keepsRows(view)} Leave what it reads as it is.`
      : "Dependent materialized view " +
        view +
        " must be removed or replaced first. If its new query does not need this, change it before the edit with MODIFY QUERY. Otherwise pause ingestion, remove the view in a separate migration or update its definition with --preserve-history --allow-destructive, then recreate it after the edit.",
  });

const readingView = (path: string, view: string) =>
  new InvalidMigration({
    path,
    reason: `View ${view} reads this, and would fail or return something else afterwards. Drop the view before this statement and create it again after it, or first replace it with a query that does not need this.`,
  });

const undone = (path: string, view: string, table: string) =>
  new InvalidMigration({
    path,
    reason: `View ${view} replaces ${table} on every refresh, which can undo this change. Drop the view first, then create it again.`,
  });

// What a view writes to, and the table whose inserts run it.
type WrittenEdge = {
  readonly destination: string;
  readonly source?: string;
  readonly replaces: boolean;
};
// Why the first view cannot replace its table beside the other one.
function conflict(
  name: string,
  { destination, replaces }: WrittenEdge,
  other: string,
  edge: WrittenEdge,
) {
  if (!replaces) return undefined;
  if (edge.destination === destination)
    return `View ${name} replaces ${destination} on every refresh and would delete the rows that ${other} writes.`;
  if (edge.source === destination)
    return `Refreshed rows of ${destination} do not reach incremental views, such as ${other}, because ${name} replaces the whole table. Use a view with REFRESH.`;
  return undefined;
}

export type ViewEdges = {
  // The table whose inserts run the view. With REFRESH, only a schedule does.
  source: string;
  refresh?: true;
  // Every table the query reads, including the source.
  sources: readonly string[];
  // Those whose stored rows it reads, and not only the inserted ones.
  stored: readonly string[];
  // Names after IN, which may be tables or columns.
  members: readonly string[];
  destination: string;
  // Why inserts through the view fail, although ClickHouse creates it. An
  // applied migration can hold such a view, and a later one must be able to
  // drop it, so checkViewWrites decides when this is an error.
  broken?: string;
};
export type ValidatedViews = Map<string, ViewEdges> &
  Reviewed & {
    // Why a view that is left at the end would never refresh. ClickHouse accepts
    // it, and the steps can be a part of a history that a later one repairs.
    unmet?: InvalidMigration | undefined;
  };
function unmetSchedule(
  schedules: ReadonlyMap<
    string,
    { readonly path: string; readonly dependsOn: readonly string[] }
  >,
  removed: ReadonlyMap<string, string>,
) {
  for (const [name, { path, dependsOn }] of schedules) {
    const waits = new Set(dependsOn);
    for (const dependency of waits) {
      const other = schedules.get(dependency);
      if (dependency === name)
        return new InvalidMigration({
          path,
          reason: `View ${name} would never refresh, because DEPENDS ON leads back to it.`,
        });
      if (!other && dependsOn.includes(dependency))
        return new InvalidMigration({
          path: removed.get(dependency) ?? path,
          reason: `View ${name} would never refresh, because it depends on ${dependency}. DEPENDS ON must name a view with REFRESH that these migrations manage.`,
        });
      for (const next of other?.dependsOn ?? []) waits.add(next);
    }
  }
  return undefined;
}
// kind is MATERIALIZED, ALIAS or EPHEMERAL.
type ColumnState = { type: string; value?: string; kind?: string };
/** Whether a table, or an ALTER of its TTL, has a TTL that combines rows. */
export const groupsRows = (ast: unknown) =>
  JSON.stringify(ast).includes('"mode":"GROUP_BY"');
const partitionOnly = (storage: object) => ({
  partition_by: "partition_by" in storage ? storage.partition_by : undefined,
});
type Copied = {
  readonly engine: string;
  readonly columns: ReadonlyMap<string, ColumnState>;
  readonly uses: readonly ColumnUse[];
  readonly partition: ReadonlySet<string>;
};
// Why the rows of a table cannot be copied into the one that replaces it.
function refusedCopy(
  { columns, computed }: { columns: readonly string[]; computed: boolean },
  from: Copied,
  to: Copied,
) {
  if ([from, to].some((t) => t.engine !== "MergeTree"))
    return "A rebuild supports only two MergeTree tables for now.";
  if (
    [from, to].some((t) =>
      t.uses.some((u) => u.clause === tableTTL || u.clause === "TTL"),
    )
  )
    return "A rebuild does not support a TTL for now.";
  // ClickHouse stores its fields as columns of their own, which are not known
  // here, so nothing could tell whether the copy has all of them.
  const nested = [...from.columns, ...to.columns].find(
    ([, { type }]) => type === "Nested",
  );
  if (nested)
    return `A rebuild does not support Nested columns such as ${nested[0]} for now.`;
  for (const [name, column] of from.columns) {
    const other = to.columns.get(name);
    if (
      !other ||
      other.kind !== column.kind ||
      (other.type !== column.type && !widening(column.type, other.type))
    )
      return `A rebuild cannot change columns, except to a larger integer type. ${name} is different.`;
    // The same number of another type can hash to another partition, and the
    // copy compares the tables by the partitions of the old one.
    if (other.type !== column.type && from.partition.has(name))
      return `${name} is in the partition key of the old table, so a rebuild cannot change its type.`;
    // The new table checks every row again, and bitNot(id) or a hash of id can
    // have another value then.
    const check = to.uses.find(
      (use) =>
        use.clause.startsWith("CONSTRAINT ") &&
        [...use.columns].some((c) => names(c, name)),
    );
    if (other.type !== column.type && check)
      return `${check.clause} uses ${name}, so a rebuild cannot change its type.`;
  }
  const added = [...to.columns.keys()].find((name) => !from.columns.has(name));
  if (added) return `A rebuild cannot add a column. ${added} is new.`;
  const stored = [...from.columns].filter(
    ([, { kind }]) => kind !== "ALIAS" && kind !== "EPHEMERAL",
  );
  const named = new Set(columns);
  const missing = stored.find(([name]) => !named.has(name))?.[0];
  if (missing || named.size !== stored.length)
    return `The copy must name every stored column${missing ? `, and ${missing} is missing` : ""}.`;
  if (computed !== stored.some(([, { kind }]) => kind === "MATERIALIZED"))
    return computed
      ? "Leave out insert_allow_materialized_columns, because no column is MATERIALIZED."
      : "Write SETTINGS insert_allow_materialized_columns = 1 before SELECT, so that the copy keeps the stored values of MATERIALIZED columns.";
  return undefined;
}
// The state of each declared column, or why ClickHouse would store another
// default than the one written.
function declaredState(
  columns: readonly (typeof declaration.Type)[],
  tokens: readonly EditorToken[],
) {
  const { defaults } = describe(tokens);
  const written = defaultExpressions(tokens);
  // Match expressions to columns by their order, because a name can be
  // written in several ways. An unquoted clause name breaks the count.
  const matched =
    written.length === columns.filter((c) => c.default_specifier).length;
  const states = new Map<string, ColumnState>();
  for (const col of columns) {
    const type = col.null_modifier ? "Nullable" : (col.data_type?.name ?? "");
    const state: ColumnState = { type };
    states.set(col.name, state);
    if (col.default_specifier && col.default_specifier !== "DEFAULT")
      state.kind = col.default_specifier;
    const expression = col.default_specifier ? written.shift() : undefined;
    const number = expression && readLiteral(expression);
    if (col.default_specifier === "DEFAULT")
      state.value =
        integer.test(type) && number?.kind === "number"
          ? String(number.value)
          : (defaults.get(col.name) ?? "");
    const misfit = defaultMisfit(col, matched ? expression : undefined);
    if (misfit)
      return misfit.certain
        ? col.default_specifier +
            " for " +
            col.name +
            " is out of range for " +
            misfit.type +
            "."
        : "Cannot check that the " +
            col.default_specifier +
            " for " +
            col.name +
            " fits " +
            misfit.type +
            (/(128|256)$/.test(misfit.type)
              ? ". Write the number in single quotes."
              : ". Write it as a plain literal, and quote names spelled like a column clause with backticks.");
  }
  return states;
}
// The declaration in ALTER TABLE t ADD COLUMN, written like a column list.
function addedColumn(
  tokens: readonly EditorToken[],
  command: { if_not_exists: boolean; first?: boolean; column?: unknown },
) {
  const start = command.if_not_exists ? 8 : 5;
  let end =
    waitSettings(tokens) ??
    tokens.length - (tokens.at(-1)?.text === ";" ? 1 : 0);
  if (command.first) end--;
  if (command.column) {
    // Step back over AFTER and a name, which can be dotted.
    while (tokens[end - 2]?.text === ".") end -= 2;
    end -= 2;
  }
  const mark = (text: string) => ({ ...tokens[0]!, text, word: false });
  return [mark("("), ...tokens.slice(start, end), mark(")")];
}
// What a name stands for in ADD COLUMN and DROP COLUMN: the column of that name,
// or else every field of a Nested column, stored as columns such as n.x.
function namedColumns(
  columns: ReadonlyMap<string, ColumnState>,
  column: string,
) {
  const exact = columns.get(column);
  if (exact && exact.type !== "Nested") return { group: false, all: [column] };
  return {
    group: true,
    all: [...columns.keys()].filter((name) => names(name, column)),
  };
}
// What an action of an ALTER TABLE changes, by name.
const changedNames = Effect.fn("Migration.changedNames")(function* (
  step: SingleStep,
) {
  const ast = yield* parseSql(step.sql);
  if (alterIndex(ast)) {
    const [command] = ast.command_list.children;
    return [
      "INDEX " +
        (command.command_type === "ADD_INDEX"
          ? command.index_decl.name
          : command.index.name),
    ];
  }
  if (alterProjection(ast)) {
    const [command] = ast.command_list.children;
    return [
      projectionClause(
        command.command_type === "ADD_PROJECTION"
          ? command.projection_decl.name
          : command.projection.name,
      ),
    ];
  }
  if (step.kind === "addColumn") return declaredColumns(ast);
  return [
    ...("column" in step && step.column ? [step.column] : []),
    ...(step.kind === "renameColumn" ? [step.to] : []),
  ];
});
// ClickHouse checks every action before it changes the table, so a statement
// with several is applied as a whole. Refuse what can still end halfway, and
// what depends on the order of the actions.
const refusedTogether = Effect.fn("Migration.refusedTogether")(function* (
  step: Extract<MigrationSteps[number], { kind: "alter" }>,
) {
  const parsed = yield* parseSql(step.sql);
  if (
    !actionList(parsed) ||
    parsed.command_list.children.length !== step.actions.length
  )
    return "Cannot tell the actions of this ALTER TABLE apart. Write one action in each statement.";
  const seen: string[] = [];
  for (const action of singleSteps([step])) {
    if (action.kind.endsWith("TTL"))
      return "A TTL change must be in a statement of its own.";
    if (action.kind === "modifyQuery" || action.kind === "modifyRefresh")
      return (
        (action.kind === "modifyQuery" ? "MODIFY QUERY" : "MODIFY REFRESH") +
        " must be in a statement of its own."
      );
    // If its mutation fails, the other actions have already run.
    if (changesParts(action.kind))
      return (
        (action.kind === "clearProjection" ? "CLEAR" : "MATERIALIZE") +
        " PROJECTION must be in a statement of its own."
      );
    for (const name of yield* changedNames(action)) {
      if (seen.some((other) => names(other, name) || names(name, other)))
        return (
          "One ALTER TABLE cannot change " +
          name +
          " twice. Write these actions in separate statements."
        );
      seen.push(name);
    }
  }
  return undefined;
});
const validate = Effect.fn("Migration.validate")(function* (
  written: MigrationSteps,
  mode: "local" | "live",
) {
  const steps = singleSteps(written);
  const together = new Map(
    written.flatMap((s) => (s.kind === "alter" ? [[s.path, s] as const] : [])),
  );
  let checked: string | undefined;
  const rewrites = new Set<string>();
  const expiring = new Map<string, boolean>();
  const refreshing = new Map<string, boolean>();
  const replacing = new Map<string, Replacing>();
  const absent = new Set<string>();
  const storedDrops = new Set<string>();
  const engineOf = new Map<string, string>();
  const ordinary = new Map<string, OrdinaryStep>();
  // Who runs each view that any earlier statement created, also if it was dropped.
  const runs = new Map<string, string>();
  const runsMaterialized = new Map<string, string>();
  const security = new Map<string, SecurityNote>();
  const replacedDictionaries = new Map<string, ReplacedDictionary>();
  const unseen = new Map<string, Set<string>>();
  const undeletable = new Map<string, boolean>();
  const notes = new Map<string, string[]>();
  const note = (path: string, text: string) =>
    notes.set(path, [...new Set(notes.get(path)).add(text)]);
  const idle = new Set<string>();
  // Statements that add a projection, and whether the table had none before each
  // statement.
  const adding = new Set<string>();
  // Actions that change nothing.
  const noop = new Set<MigrationSteps[number]>();
  const bare = new Map<string, boolean>();
  const views: ValidatedViews = Object.assign(new Map<string, ViewEdges>(), {
    rewrites,
    expiring,
    refreshing,
    replacing,
    ordinary,
    security,
    replacedDictionaries,
    unseen,
    absent,
    storedDrops,
    undeletable,
    engines: engineOf,
    notes,
    idle,
  });
  // What each active view writes to, and the table whose inserts run it.
  const edges = new Map<string, WrittenEdge>();
  const replacer = (table: string) =>
    [...edges].find(([, e]) => e.replaces && e.destination === table)?.[0];
  // Views that replaced their table until an earlier statement dropped them.
  const replaced = new Map<string, string>();
  // The active views with REFRESH, and the views that each one waits for.
  const schedules = new Map<
    string,
    { path: string; dependsOn: readonly string[] }
  >();
  const removed = new Map<string, string>();
  const activeViews = new Map<string, ViewFacts & Wildcard>();
  // The active views that keep their own rows. They are also in activeViews.
  const storedViews = new Set<string>();
  // The ordinary views that exist, with what their queries read.
  const ordinaryViews = new Map<string, Reads>();
  // The dictionaries that exist, with the table and the columns that they read.
  const dictionaries = new Map<
    string,
    {
      source: string | undefined;
      columns: readonly string[];
      attributes: ReadonlyMap<string, string>;
      key: string;
    }
  >();
  // The dictionaries that each view looks something up in.
  const viewLookups = new Map<string, DictionaryUses>();
  const usersOf = (dictionary: string) => {
    const users: { by: string; attributes: ReadonlySet<string> }[] = [];
    const add = (by: string, attributes?: ReadonlySet<string>) =>
      attributes && users.push({ by, attributes });
    for (const [name, { uses }] of tables)
      for (const use of uses)
        add(
          `the ${use.clause} expression of ${name}.${use.owner}`,
          use.dictionaries?.get(dictionary),
        );
    for (const [name, used] of viewLookups)
      add(`the view ${name}`, used.get(dictionary));
    return users;
  };
  const readsDictionary = (names: Iterable<string>) => {
    const found = [...names].find((name) => dictionaries.has(name));
    return (
      found &&
      `A view cannot read the dictionary ${found} as a table. Use dictGet or dictHas.`
    );
  };
  // Whether a dictionary reads a table, also through the defaults of another.
  const readsFrom = (
    dictionary: string,
    table: string,
    seen = new Set<string>(),
  ): boolean => {
    const source = dictionaries.get(dictionary)?.source;
    if (source === undefined || seen.has(source)) return false;
    seen.add(source);
    return (
      source === table ||
      (tables.get(source)?.uses ?? []).some((use) =>
        [...(use.dictionaries?.keys() ?? [])].some((d) =>
          readsFrom(d, table, seen),
        ),
      )
    );
  };
  // The dictionaries that a statement uses, or why it is refused.
  const lookUp = (path: string, name: string, kind: string, ast: unknown) => {
    for (const use of lookups(ast)) {
      if (typeof use === "string") return use;
      const known = dictionaries.get(use.dictionary)?.attributes;
      if (!known)
        return `No dictionary ${use.dictionary} exists at this point. Clickbox supports dictGet and dictHas only for a dictionary that an earlier migration creates.`;
      const missing = use.attributes.find((a) => !known.has(a));
      if (missing !== undefined)
        return `Dictionary ${use.dictionary} has no attribute ${missing}.`;
      if (kind === "addColumn" && readsFrom(use.dictionary, name))
        return `Dictionary ${use.dictionary} needs the rows of ${name}, so no default of ${name} can use it. ClickHouse refuses such a cycle.`;
    }
    const used = dictionaryUses(ast);
    if (used.size)
      note(
        path,
        `${name} uses the dictionary ${[...used.keys()].join(", ")}. While ClickHouse cannot load it, for example because its source is down, the inserts and queries that need it fail.` +
          (kind === "addColumn"
            ? " For older rows, ClickHouse looks the value up each time it reads them, until a merge stores it. So the value can still change."
            : ""),
      );
    return used;
  };
  // ClickHouse refuses some of these, and only once the statement arrives. After
  // the others, the dictionary fails to load or reads something else.
  const breaksDictionary = (step: SingleStep) => {
    for (const [name, { source, columns }] of dictionaries) {
      if (source === undefined) continue;
      const again = `Drop the dictionary before this statement and create it again after it.`;
      if (
        step.kind === "dropTable" ||
        step.kind === "renameTable" ||
        step.kind === "exchangeTables"
          ? step.target === source ||
            (step.kind === "exchangeTables" && step.to === source)
          : false
      )
        return `Dictionary ${name} reads ${source}. ${again}`;
      if (step.target !== source) continue;
      const column =
        step.kind === "dropColumn" ||
        step.kind === "renameColumn" ||
        (step.kind === "modifyColumn" &&
          step.dataType &&
          step.dataType !== tables.get(source)?.columns.get(step.column)?.type)
          ? columns.find((c) => names(c, step.column))
          : undefined;
      if (column)
        return `Dictionary ${name} reads ${source}.${column}. ${again}`;
    }
    return undefined;
  };
  // Views with SELECT * keep the columns that they were created with.
  const missColumns = (path: string, source: string) => {
    const names = [...ordinaryViews]
      .filter(([, reads]) => reads.star && reads.tables.has(source))
      .map(([name]) => name);
    if (names.length) unseen.set(path, new Set(names));
  };
  // A view that is dropped or replaced later in the migration misses nothing.
  const refreshed = (path: string, name: string) => {
    for (const [earlier, names] of unseen)
      if (batchKey(earlier) === batchKey(path)) names.delete(name);
  };
  const tables = new Map<
    string,
    {
      engine: string;
      // Whether its TTL combines rows.
      groups: boolean;
      keys: Set<string>;
      partition: ReadonlySet<string>;
      columns: Map<string, ColumnState>;
      uses: readonly ColumnUse[];
      // The settings that decide what happens to projections.
      modes: Map<string, string>;
      // The statements that built projections, by name.
      built?: Map<string, string>;
      // What the statements that added projections say about older rows, by name.
      uncovered?: Map<string, { path: string; text: string }>;
      // The migration that certainly created it, so any rows are from there.
      created?: string;
      // Whether anything in the migrations has written to it.
      written?: boolean;
    }
  >();

  // The tables that were there before the migration of the current statement.
  let batch: { key: string; names: ReadonlySet<string> } | undefined;

  // SELECT * leaves out computed columns. Assume that an unknown table has any.
  const has = (name: string, column: string) =>
    tables.get(name)?.columns.has(column) ?? true;
  const returned = (name: string, column: string) => {
    const table = tables.get(name);
    const found = table?.columns.get(column);
    return !table || (!!found && !found.kind);
  };
  const prefix =
    mode === "local"
      ? "Unsupported embedded replay. "
      : "Unsupported deployment SQL. ";
  const defined = yield* definedViews(steps);
  for (const [i, original] of steps.entries()) {
    // These give a view that exists another definition.
    const step = defined[i]!;
    if (batch?.key !== migration(step.path))
      batch = { key: migration(step.path), names: new Set(tables.keys()) };
    const alters =
      original.kind === "modifyQuery" || original.kind === "modifyRefresh";
    if (!localName(step.target))
      return yield* new InvalidMigration({
        path: step.path,
        reason: "Expected a local table name",
      });
    let external: string | undefined;
    let created: DictionaryUses = new Map();
    const whole = together.get(step.path);
    const separate = (what: string) =>
      what + " must be in a statement of its own.";
    const verdict = yield* Effect.gen(function* () {
      if (whole && checked !== step.path) {
        checked = step.path;
        const refused = yield* refusedTogether(whole);
        if (refused) return refused;
        // What may be combined depends on the table.
        if (!tables.has(step.target))
          return "No table " + step.target + " exists at this point.";
      }
      const named = "to" in step ? [step.target, step.to] : [step.target];
      const kept = named.find((name) => !!name && storedViews.has(name));
      if (
        kept &&
        step.kind !== "dropView" &&
        (step.kind !== "renameColumn" || kept === step.target)
      )
        return creates(step)
          ? kept + " already exists at this point."
          : keepsRows(kept);
      const view = named.find((name) => !!name && ordinaryViews.has(name));
      if (
        view &&
        step.kind !== "ordinaryView" &&
        step.kind !== "dropView" &&
        // The name of a column.
        (step.kind !== "renameColumn" || view === step.target)
      )
        return creates(step)
          ? view + " already exists at this point."
          : step.kind === "insert"
            ? view + " is a view. Insert into the table that it reads."
            : step.kind === "dropTable" || step.kind === "dropDictionary"
              ? view + " is a view. Use DROP VIEW."
              : view +
                " is a view. Use CREATE OR REPLACE VIEW, or DROP VIEW and CREATE VIEW.";
      const dictionary = named.find((name) => !!name && dictionaries.has(name));
      if (
        dictionary &&
        step.kind !== "dropDictionary" &&
        !(step.kind === "dictionary" && step.replace) &&
        (step.kind !== "renameColumn" || dictionary === step.target)
      )
        return creates(step)
          ? dictionary + " already exists at this point, as a dictionary."
          : dictionary +
              " is a dictionary. Clickbox supports only CREATE, CREATE OR REPLACE and DROP DICTIONARY for it.";
      const breaking = breaksDictionary(step);
      if (breaking) return breaking;
      if (step.kind === "dropDictionary") {
        const user = dictionaries.has(step.target) && usersOf(step.target)[0];
        if (user)
          return `Dictionary ${step.target} is used by ${user.by}. Without the dictionary, inserts or queries there would fail. Remove that first.`;
        if (dictionaries.delete(step.target)) return true;
        if (tables.has(step.target))
          return step.target + " is a table. Use DROP TABLE.";
        if (activeViews.has(step.target))
          return step.target + " is a materialized view. Use DROP VIEW.";
        if (!step.ifExists)
          return "No dictionary " + step.target + " exists at this point.";
        absent.add(step.path);
        return true;
      }
      if (step.kind === "dictionary") {
        const { target, source, columns, attributes, key } = step;
        if (tables.has(target) || activeViews.has(target))
          return target + " already exists at this point.";
        const table = source === undefined ? undefined : tables.get(source);
        if (source !== undefined && !table)
          return `A dictionary can only read a table that an earlier migration creates, and ${source} is not one.`;
        const missing = columns.find((column) => {
          const kind = table?.columns.get(column)?.kind;
          return !table?.columns.has(column) || kind === "EPHEMERAL";
        });
        if (table && missing)
          return `The dictionary reads ${source}.${missing}, which is not a column that ClickHouse can read.`;
        const before = dictionaries.get(target);
        dictionaries.set(target, { source, columns, attributes, key });
        // Only a replacement can close a cycle, because nothing uses a new one.
        const cycle =
          source !== undefined &&
          (table?.uses ?? []).some((use) =>
            [...(use.dictionaries?.keys() ?? [])].some((d) =>
              readsFrom(d, source),
            ),
          );
        if (cycle)
          return `A default of ${source} uses the dictionary ${target}, directly or through another table, so the dictionary cannot read ${source}. ClickHouse refuses such a cycle.`;
        if (before) {
          const taken = takenAway(before, step);
          replacedDictionaries.set(step.path, {
            users: usersOf(target),
            takes: taken.key || taken.attributes.size > 0,
          });
        }
        return true;
      }
      // A refresh copies the definition when it starts, and swaps in a table with
      // only its own rows when it ends.
      if (
        !creates(step, "table", "materialized view") &&
        step.kind !== "dropView"
      ) {
        for (const name of step.kind === "exchangeTables"
          ? [step.target, step.to]
          : [step.target]) {
          const view = replacer(name);
          if (view) return yield* undone(step.path, view, name);
        }
      }
      if (step.kind === "insert") {
        const table = tables.get(step.target);
        if (table) table.written = true;
        if (step.copy) {
          const from = tables.get(step.copy.from);
          if (!from)
            return "No table " + step.copy.from + " exists at this point.";
          if (!table)
            return "No table " + step.target + " exists at this point.";
          // restart drops this table, so it can never be one that was there.
          if (table.created !== migration(step.path))
            return `The rebuild must create ${step.target} itself. Leave out IF NOT EXISTS.`;
          return refusedCopy(step.copy, from, table) ?? true;
        }
        return (
          step.literalSeed ||
          "INSERT needs an unqualified table and literal VALUES rows."
        );
      }
      if (alters) {
        // This also finds a syntax error at its place in the file.
        const refused = refusedAlter(yield* parseSql(original.sql));
        if (refused) return refused;
      }
      if (step.kind === "modifyQuery")
        return "No materialized view " + step.target + " exists at this point.";
      if (step.kind === "modifyRefresh")
        return "No view " + step.target + " with REFRESH exists at this point.";
      const ast = yield* parseSql(step.sql);
      external = outside(ast);
      if (
        !external &&
        (step.kind === "addColumn" ||
          creates(step, "table", "view", "materialized view"))
      ) {
        const looked = lookUp(step.path, step.target, step.kind, ast);
        if (typeof looked === "string") return looked;
        if (creates(step, "view", "materialized view")) created = looked;
      }
      const table = tables.get(step.target);
      if (table && !table.groups) engineOf.set(step.path, table.engine);
      if (step.kind === "dropView") {
        if (storedViews.has(step.target)) {
          // Queries read this one by its name, like a table.
          for (const [name, reads] of ordinaryViews)
            if (breaksView(readsOnly(reads), step.target))
              return yield* readingView(step.path, name);
          storedViews.delete(step.target);
          storedDrops.add(step.path);
        }
        viewLookups.delete(step.target);
        if (step.ifExists && tables.has(step.target))
          return step.target + " is a table. Use DROP TABLE.";
        if (ordinaryViews.delete(step.target)) {
          ordinary.set(step.path, { replaces: false });
          refreshed(step.path, step.target);
          return true;
        }
        if (!activeViews.delete(step.target) && step.ifExists) {
          absent.add(step.path);
          return true;
        }
        if (schedules.delete(step.target)) refreshing.set(step.path, false);
        const edge = edges.get(step.target);
        edges.delete(step.target);
        if (edge?.replaces) {
          replacing.set(step.path, { does: "drop" });
          replaced.set(step.target, edge.destination);
        }
        removed.set(step.target, step.path);
        return true;
      }
      // ClickHouse would drop the view.
      if (step.kind === "dropTable" && activeViews.has(step.target))
        return step.target + " is a materialized view. Use DROP VIEW.";
      if (step.kind === "dropTable" && step.ifExists && !table) {
        absent.add(step.path);
        return true;
      }
      if (step.kind === "dropColumn" && step.ifExists) {
        if (!table) return "No table " + step.target + " exists at this point.";
        const { group, all } = namedColumns(table.columns, step.column);
        if (!all.length) {
          // The rest of the statement has to run, and this part must not.
          if (whole)
            return (
              "There is no column " +
              step.target +
              "." +
              step.column +
              " to drop. " +
              separate("DROP COLUMN IF EXISTS of a missing column")
            );
          absent.add(step.path);
          return true;
        }
        if (group)
          return (
            "ClickHouse ignores DROP COLUMN IF EXISTS for a Nested column, such as " +
            step.target +
            "." +
            step.column +
            ". Leave out IF EXISTS."
          );
      }
      if (step.kind === "create") {
        const refused = refusedTable(ast);
        if (refused || !tableShape(ast) || ast.table !== step.target)
          return refused;
        const tokens = yield* editorTokens(step.sql);
        const columns = declaredState(
          ast.columns_list.columns.children,
          tokens,
        );
        if (typeof columns === "string") return columns;
        if (tables.has(step.target))
          return (
            ast.if_not_exists ||
            "Table " + step.target + " already exists at this point."
          );
        const uses = usesOf(ast, yield* parseExact(step.sql));
        const modes = assignedSettings(ast);
        if (modes.get(mergeMode) === "ignore" && projectionsOf(uses).length)
          note(step.path, wrongProjections);
        tables.set(step.target, {
          engine: ast.storage.engine.name,
          groups: groupsRows(ast),
          keys: keyColumns(ast.storage),
          partition: keyColumns(partitionOnly(ast.storage)),
          columns,
          uses,
          modes,
          ...(!ast.if_not_exists && { created: migration(step.path) }),
        });
        return true;
      }
      if (step.kind === "addColumn") {
        const refused = refusedAlter(ast);
        if (refused || !addColumn(ast) || ast.table !== step.target)
          return refused;
        const [command] = ast.command_list.children;
        const types = declaredState(
          [command.col_decl],
          addedColumn(yield* editorTokens(step.sql), command),
        );
        if (typeof types === "string") return types;
        for (const name of types.keys())
          if (table && namedColumns(table.columns, name).all.length)
            return (
              command.if_not_exists ||
              "Column " +
                step.target +
                "." +
                name +
                " already exists at this point" +
                alike(step.sql)
            );
        // Some queries stop working once the table has another column.
        for (const [name, view] of activeViews)
          for (const column of types.keys())
            if (
              breaksView(view, step.target, column, true) ||
              startsWriting(view, step.target, column, has, returned)
            )
              return yield* dependentView(step.path, name, storedViews);
        for (const [name, reads] of ordinaryViews)
          for (const column of types.keys())
            if (breaksView(readsOnly(reads), step.target, column, true))
              return yield* readingView(step.path, name);
        missColumns(step.path, step.target);
        for (const [name, type] of types) table?.columns.set(name, type);
        if (whole && command.col_decl.ttl)
          return separate("A new column with a TTL");
        // A TTL deletes values that are older than it allows.
        if (command.col_decl.ttl)
          expiring.set(step.path, table?.created !== migration(step.path));
        if (table)
          table.uses = [
            ...table.uses,
            ...columnUses({
              columns_list: { columns: { children: [command.col_decl] } },
            }),
          ];
        return true;
      }
      if (step.kind === "addIndex" || step.kind === "dropIndex") {
        const refused = refusedAlter(ast);
        if (refused || !alterIndex(ast) || ast.table !== step.target)
          return refused;
        if (!table) return true;
        const written = yield* parseExact(step.sql);
        if (!alterIndex(written)) return refused;
        const [command] = written.command_list.children;
        const adds = command.command_type === "ADD_INDEX";
        const { name } = adds ? command.index_decl : command.index;
        const clause = indexClause(name);
        if (table.uses.some((use) => use.clause === clause) === adds) {
          if (!(adds ? command.if_not_exists : command.if_exists))
            return adds
              ? `Index ${step.target}.${name} already exists at this point.`
              : `No index ${step.target}.${name} exists at this point.`;
          noop.add(step);
          return true;
        }
        table.uses = adds
          ? [
              ...table.uses,
              ...usesOf(
                declared(ast.command_list.children[0]),
                declared(command),
              ),
            ]
          : table.uses.filter((use) => use.clause !== clause);
        return true;
      }
      if (
        step.kind === "addProjection" ||
        step.kind === "dropProjection" ||
        step.kind === "materializeProjection" ||
        step.kind === "clearProjection"
      ) {
        const refused = refusedAlter(ast);
        if (refused || !alterProjection(ast) || ast.table !== step.target)
          return refused;
        const { target } = step;
        // What ClickHouse accepts depends on the engine and the settings.
        if (!table) return "No table " + target + " exists at this point.";
        const written = yield* parseExact(step.sql);
        if (!alterProjection(written)) return refused;
        const [command] = written.command_list.children;
        const adds = command.command_type === "ADD_PROJECTION";
        const { name } = adds ? command.projection_decl : command.projection;
        const present = projectionsOf(table.uses);
        const parts = changesParts(step.kind);
        if (parts && !adds && command.partition)
          return "Not supported: IN PARTITION.";
        // Clickbox follows the mutation on one server, so it could not tell
        // whether the others are done.
        if (
          parts &&
          ast.settings_ast?.changes.some(
            (set) => String(set.value.value) === "2",
          )
        )
          return "This statement cannot wait for all replicas. Leave SETTINGS out, or use 1. To see when the other replicas are done, look at system.mutations on each of them.";
        if (!bare.has(step.path)) bare.set(step.path, !present.length);
        const missing = (projection: string) =>
          `No projection ${target}.${projection} exists at this point.`;
        if (table.engine === "Memory")
          return (
            "A projection needs a MergeTree table. " + target + " uses Memory."
          );
        if (present.includes(name) === adds) {
          if (!(adds ? command.if_not_exists : command.if_exists))
            return adds
              ? `Projection ${target}.${name} already exists at this point.`
              : missing(name);
          idle.add(idleKey(step.path, name));
          noop.add(step);
          return true;
        }
        const covers = `The projection covers only rows that are inserted from now on. To build it for the others too, run ALTER TABLE ${target} MATERIALIZE PROJECTION ${quotedName(name)} afterwards, also in a migration. It reads the whole table.`;
        const mode = table.modes.get(mergeMode) ?? "throw";
        const choose = `Set it to 'rebuild' first: ALTER TABLE ${target} MODIFY SETTING ${mergeMode} = 'rebuild'. With 'drop', merges remove the projection from the parts that they write.`;
        table.built ??= new Map();
        const built = table.built.get(name);
        if (step.kind === "materializeProjection") {
          if (mode === "ignore") return `${wrongProjections} ${choose}`;
          // The statement that added it need not say what to do next.
          const added = table.uncovered?.get(name);
          if (added && migration(added.path) === migration(step.path))
            notes.set(
              added.path,
              notes.get(added.path)!.filter((text) => text !== added.text),
            );
          table.built.set(name, step.path);
          note(
            step.path,
            "ClickHouse builds the projection for the rows that are already stored, and can read the whole table for it. No rows change. On a large table this can take hours. It needs free disk space for the projection, and for up to twice its size while it builds it.",
          );
          return true;
        }
        table.built.delete(name);
        if (step.kind === "clearProjection") {
          note(
            step.path,
            "This deletes the stored data of the projection, but no rows. Queries may be slower until it is built again." +
              (built
                ? ` It throws away what MATERIALIZE PROJECTION in ${built} built, so the projection does not cover the rows that are stored now. ${migration(built) === migration(step.path) ? "Write CLEAR PROJECTION before it" : "Run MATERIALIZE PROJECTION again after this"}.`
                : ""),
          );
          return true;
        }
        if (!adds) {
          note(step.path, "Queries may be slower without the projection.");
          table.uses = table.uses.filter(
            (use) => use.clause !== projectionClause(name),
          );
          return true;
        }
        // ClickHouse ignores such a name without an error.
        const anchor = command.projection?.name;
        if (anchor !== undefined && !present.includes(anchor))
          return missing(anchor);
        if (mode === "ignore") return `${wrongProjections} ${choose}`;
        if (table.engine !== "MergeTree" && mode === "throw")
          return `ClickHouse refuses projections on a ${table.engine} table while ${mergeMode} is 'throw', which is the default. ${choose}`;
        note(step.path, covers);
        table.uncovered ??= new Map();
        table.uncovered.set(name, { path: step.path, text: covers });
        adding.add(step.path);
        if (bare.get(step.path) && refusesDelete(table.modes))
          undeletable.set(step.path, table.created !== migration(step.path));
        table.uses = [
          ...table.uses,
          ...usesOf(declared(ast.command_list.children[0]), declared(command)),
        ];
        return true;
      }
      if (
        step.kind === "modifyTTL" ||
        step.kind === "removeTTL" ||
        step.kind === "modifyColumnTTL" ||
        step.kind === "removeColumnTTL"
      ) {
        const refused = refusedAlter(ast);
        if (refused || !alterTTL(ast) || ast.table !== step.target)
          return refused;
        const [command] = ast.command_list.children;
        const owner = command.col_decl?.name;
        if (table && owner !== undefined && !table.columns.has(owner))
          return (
            "No column " + step.target + "." + owner + " exists at this point."
          );
        if (step.kind === "modifyTTL" || step.kind === "modifyColumnTTL")
          expiring.set(step.path, table?.created !== migration(step.path));
        if (table && owner === undefined)
          table.groups = groupsRows(command.ttl ?? null);
        if (table)
          table.uses = [
            ...table.uses.filter((use) =>
              owner === undefined
                ? use.clause !== tableTTL
                : use.owner !== owner || use.clause !== "TTL",
            ),
            ...columnUses({
              columns_list: {
                columns: {
                  children: command.col_decl ? [command.col_decl] : [],
                },
              },
              storage: { ttl_table: command.ttl },
            }),
          ];
        return true;
      }
      if (step.kind === "modifySetting" || step.kind === "resetSetting") {
        const refused = refusedAlter(ast);
        if (refused || !alterSettings(ast) || ast.table !== step.target)
          return refused;
        // Whether this deletes rows depends on the engine.
        if (!table) return "No table " + step.target + " exists at this point.";
        if (step.kind === "resetSetting" && table.engine === "Memory")
          return "ClickHouse cannot reset the settings of a Memory table. Set each one to its default instead.";
        if (whole && table.engine === "Memory")
          return separate("A setting change of a Memory table");
        // Changing any setting of a Memory table applies its limits again, and
        // deletes the rows beyond them.
        if (table.engine === "Memory")
          expiring.set(step.path, table.created !== migration(step.path));
        const before = new Map(table.modes);
        for (const name of alteredSettings(ast).reset) table.modes.delete(name);
        for (const [name, value] of assignedSettings(ast))
          table.modes.set(name, value);
        if (!projectionsOf(table.uses).length) return true;
        // Migrations with these could be applied before Clickbox knew
        // projections, so they still can.
        const [was, mode] = [before, table.modes].map(
          (modes) => modes.get(mergeMode) ?? "throw",
        );
        if (was !== mode && mode === "ignore") {
          if (adding.has(step.path))
            return `${wrongProjections} Use 'rebuild' or 'drop' instead.`;
          note(step.path, wrongProjections);
        }
        if (was !== mode && mode === "throw" && table.engine !== "MergeTree")
          note(
            step.path,
            `ClickHouse cannot create a ${table.engine} table that has a projection while ${mergeMode} is 'throw', so this definition cannot be used for a new table. Drop the projections first, or use 'rebuild'.`,
          );
        // The settings can follow the first projection in the same statement.
        if (!refusesDelete(table.modes)) undeletable.delete(step.path);
        else if (adding.has(step.path) && bare.get(step.path))
          undeletable.set(step.path, table.created !== migration(step.path));
        else if (!refusesDelete(before)) note(step.path, noDelete(step.target));
        return true;
      }
      if (
        step.kind === "modifyCodec" ||
        step.kind === "commentColumn" ||
        step.kind === "modifyComment"
      ) {
        const refused = refusedAlter(ast);
        if (refused || !alterColumn(ast) || ast.table !== step.target)
          return refused;
        if (!table) return "No table " + step.target + " exists at this point.";
        if (step.kind !== "modifyComment" && !table.columns.has(step.column))
          return (
            "No column " +
            step.target +
            "." +
            step.column +
            " exists at this point."
          );
        return true;
      }
      // Views follow the names, so the replay checks them against the tables that
      // they get.
      if (step.kind === "exchangeTables") {
        if (!localName(step.to)) return "Expected a local table name.";
        if (step.target === step.to) return "Name two different tables.";
        for (const name of [step.target, step.to]) {
          const table = tables.get(name);
          if (!table) return "No table " + name + " exists at this point.";
          // Recovery can need a restart, which empties a Memory table.
          if (table.engine === "Memory")
            return (
              "EXCHANGE TABLES needs two MergeTree tables. " +
              name +
              " uses Memory."
            );
        }
        const refuses = (name: string) => {
          const { uses, modes } = tables.get(name)!;
          return projectionsOf(uses).length > 0 && refusesDelete(modes);
        };
        for (const [name, other] of [
          [step.target, step.to],
          [step.to, step.target],
        ] as const)
          if (
            !refuses(name) &&
            refuses(other) &&
            // Nothing can depend on a name that this migration made up.
            batch?.names.has(name)
          )
            note(step.path, noDelete(name));
        exchange(tables, step.target, step.to);
        return true;
      }
      if (step.kind === "ordinaryView") {
        const refused = refusedOrdinary(ast);
        if (refused || !ordinaryView(ast) || ast.table !== step.target)
          return refused;
        const { target } = step;
        const unclear = yield* securityProblem(step.sql, ast);
        if (unclear) return unclear;
        // ClickHouse would replace either one and delete what it holds.
        if (table || activeViews.has(target))
          return step.replace
            ? target +
                (table
                  ? " is a table, and CREATE OR REPLACE VIEW would delete its rows. Use another name."
                  : " is a materialized view, and CREATE OR REPLACE VIEW would delete it. Use DROP VIEW first.")
            : target + " already exists at this point.";
        const replaces = ordinaryViews.has(target);
        if (replaces && !step.replace)
          return target + " already exists at this point.";
        const reads = queryReads(ast.select);
        const used = readsDictionary([...reads.tables, ...reads.members]);
        if (used) return used;
        const [member] = reads.memberTables;
        if (member !== undefined && !external)
          return (
            "Not supported: table, column or alias after IN (" +
            member +
            "). Use a subquery, such as IN (SELECT id FROM " +
            member +
            "), or has() for an array."
          );
        const nested = [...reads.tables].find(
          (t) => activeViews.has(t) && !storedViews.has(t),
        );
        if (nested)
          return (
            "Name a table instead of the materialized view " + nested + "."
          );
        const parts = yield* ordinaryParts(step.sql);
        const [from, to] = [runs.get(target), parts?.runs ?? invoker];
        if (from !== undefined && from !== invoker && !parts?.securityAt.length)
          return leavesOut(target, from);
        runs.set(target, to);
        ordinaryViews.delete(target);
        refreshed(step.path, target);
        // Also after DROP VIEW, if a view still reads it.
        missColumns(step.path, target);
        ordinaryViews.set(target, reads);
        viewLookups.set(target, created);
        ordinary.set(step.path, {
          reads: hasBytes(step.sql)
            ? queryReads(
                ((yield* parseExact(step.sql)) as { select?: unknown }).select,
              )
            : reads,
          replaces,
        });
        const says = securityNote(target, from, to, reads.tables);
        if (says) security.set(step.path, says);
        return true;
      }
      if (!creates(step, "materialized view")) {
        for (const [name, v] of activeViews)
          if (
            breaksView(v, step.target, step.column) ||
            // A new default also changes the columns computed from it.
            (step.kind === "modifyColumn" &&
              v.reads.tables.has(step.target) &&
              computedFrom(table?.uses ?? [], step.column).some((c) =>
                v.reads.columns.has(c),
              )) ||
            (step.kind === "renameColumn" &&
              renameBreaksView(v, step.target, step.to))
          )
            return yield* dependentView(step.path, name, storedViews);
        // A new default reads the same through a view. The replay finds a type
        // that a view does not have yet, because another statement can replace it.
        if (step.kind !== "modifyColumn")
          for (const [name, reads] of ordinaryViews)
            if (
              breaksView(readsOnly(reads), step.target, step.column) ||
              (step.kind === "renameColumn" &&
                renameBreaksView(readsOnly(reads), step.target, step.to))
            )
              return yield* readingView(step.path, name);
        if (step.kind === "dropTable" || step.kind === "renameTable") {
          if (!table)
            return "No table " + step.target + " exists at this point.";
          if (step.kind === "renameTable") {
            if (!localName(step.to)) return "Expected a local table name.";
            if (tables.has(step.to))
              return "Table " + step.to + " already exists at this point.";
            tables.set(step.to, table);
          }
          tables.delete(step.target);
          return true;
        }
        const column = step.target + "." + step.column;
        // With a column n, another column can be called n.x and is not part of it.
        const alone =
          !!table && !namedColumns(table.columns, step.column).group;
        const includes = (name: string) =>
          names(name, step.column) &&
          (name === step.column || !alone || !table.columns.has(name));
        if ([...(table?.keys ?? [])].some(includes))
          return (
            "Column " +
            column +
            " is used by the table's engine, sorting key or partition key."
          );
        // ClickHouse can widen a column that an expression uses, but the result
        // of the expression can change, and later inserts can then fail.
        const widens =
          step.kind === "modifyColumn" &&
          !!step.dataType &&
          table?.columns.get(step.column)?.type !== step.dataType;
        const used = table?.uses.find(
          (use) =>
            use.owner !== step.column &&
            (step.kind === "dropColumn" ||
              (widens && !use.plain) ||
              (step.kind === "renameColumn" && use.projection)) &&
            ((step.kind === "renameColumn" && use.star) ||
              [...use.columns].some(includes)),
        );
        if (used)
          return (
            "Column " +
            column +
            " is used by " +
            (used.owner
              ? (used.clause === "TTL"
                  ? "the TTL of "
                  : "the " + used.clause + " expression of ") + used.owner
              : used.clause) +
            "."
          );
        if (step.kind === "modifyColumn") {
          const previous = table?.columns.get(step.column);
          if (!table || !previous)
            return "No column " + column + " exists at this point.";
          if (previous.kind)
            return (
              "MODIFY COLUMN does not support " +
              previous.kind +
              " columns, such as " +
              column +
              "."
            );
          if (!/^(String|U?Int(8|16|32|64))$/.test(previous.type))
            return (
              "MODIFY COLUMN supports String and integer columns. " +
              column +
              " is " +
              previous.type +
              "."
            );
          // A literal takes the place of the previous default.
          const replaced = () => {
            table.uses = table.uses.filter(
              (use) => use.owner !== step.column || use.clause !== "DEFAULT",
            );
          };
          if (!step.dataType) {
            delete previous.value;
            replaced();
            return true;
          }
          const tokens = yield* editorTokens(step.sql);
          const valueTokens = tokens
            .slice(8, waitSettings(tokens))
            .filter((t) => t.text !== ";");
          let value = previous.value;
          if (tokens[7]?.text.toUpperCase() === "DEFAULT") {
            if (!literal(step.dataType, valueTokens))
              return (
                "DEFAULT for " +
                step.column +
                " must be a quoted String or an in-range integer literal on a matching type."
              );
            if (step.dataType !== "String")
              value = BigInt(
                valueTokens.map((t) => t.text).join(""),
              ).toString();
            replaced();
          }
          if (previous.type !== step.dataType) {
            if (!widening(previous.type, step.dataType))
              return (
                "Cannot change " +
                column +
                " from " +
                previous.type +
                " to " +
                step.dataType +
                ". Only integers of the same signedness can be widened."
              );
            if (table.engine !== "MergeTree")
              return "Widening a column needs a MergeTree table.";
            if (value !== previous.value)
              return "Change the type and the DEFAULT in separate statements.";
            if (whole) return separate("A type change");
            rewrites.add(step.path);
          }
          table.columns.set(step.column, {
            type: step.dataType,
            ...(value === undefined ? {} : { value }),
          });
          return true;
        }
        if (!table) return true;
        if (step.kind === "renameColumn") {
          const { column, to } = step;
          const renamed = (name: string) => (name === column ? to : name);
          table.columns.set(to, table.columns.get(column) ?? { type: "" });
          table.uses = table.uses.map(({ owner, ...use }) => ({
            ...use,
            ...(owner && { owner: renamed(owner) }),
            columns: new Set([...use.columns].map(renamed)),
          }));
          table.columns.delete(column);
          return true;
        }
        const gone = new Set(namedColumns(table.columns, step.column).all);
        table.uses = table.uses.filter(
          ({ owner }) => owner === undefined || !gone.has(owner),
        );
        for (const name of gone) table.columns.delete(name);
        return true;
      }
      const stores = step.kind === "storedView";
      const refused = stores ? refusedStored(ast) : refusedView(ast);
      if (
        refused ||
        !(storedView(ast) || writingView(ast)) ||
        storedView(ast) !== stores ||
        ast.table !== step.target
      )
        return refused;
      if (storedView(ast)) {
        // The name of a column can contain an expression of the query.
        if (external) return outsideDatabase(external);
        const columns = declaredState(
          ast.columns_list.columns.children,
          yield* editorTokens(step.sql),
        );
        if (typeof columns === "string") return columns;
      }
      const misread = yield* misreadView(step.sql, ast);
      if (misread) return misread;
      const reads = queryReads(ast.select);
      const source = trigger(ast.select);
      const destination = stores
        ? step.target
        : (ast.targets.targets[0].table_name ?? "");
      if (!source) return "A view needs a table as its first source.";
      if (!stores && destination !== step.destination)
        return "Write the TO table name without quotes.";
      // IF NOT EXISTS would keep the old query without saying so.
      for (const known of [activeViews, tables])
        if (!alters && known.has(step.target))
          return step.target + " already exists at this point.";
      const nested = [...reads.tables, ...reads.members, destination].find(
        (t) => activeViews.has(t),
      );
      if (nested && storedViews.has(nested))
        // One with REFRESH runs on its schedule.
        return nested === source && !("refresh" in step && step.refresh)
          ? `${step.target} reads ${nested}, a materialized view that keeps its own rows. ClickHouse accepts this without an error, but never runs a view for the rows of ${nested}.`
          : `${step.target} uses ${nested}, a materialized view that keeps its own rows. Clickbox does not support that in another materialized view.`;
      if (nested)
        return "Name a table instead of the materialized view " + nested + ".";
      const used = readsDictionary([
        ...reads.tables,
        ...reads.members,
        destination,
      ]);
      if (used) return used;
      const plain = [...reads.tables, ...reads.members, destination].find((t) =>
        ordinaryViews.has(t),
      );
      if (plain)
        return `A materialized view cannot use the view ${plain}. Name the tables that it reads.`;
      // It can take the name of a view that was dropped.
      const reader = [...ordinaryViews].find(([, r]) =>
        r.tables.has(step.target),
      );
      if (reader)
        return `View ${reader[0]} reads ${step.target}, and cannot read a materialized view. Drop ${reader[0]} first, or replace it with a query that reads ${destination}.`;
      // ClickHouse stores IN b as IN (db.b). If a table or an alias has the
      // name of the database, that is column b instead.
      const [member] = reads.members;
      if (member !== undefined && !external)
        return (
          "Not supported: table, column or alias after IN (" +
          member +
          "). Use a subquery, such as IN (SELECT id FROM " +
          member +
          ")."
        );
      const refresh = writingView(ast) ? ast.refresh_strategy : undefined;
      const replaces = !!refresh && !refresh.append;
      const target = tables.get(destination);
      if (
        original.kind === "modifyRefresh" &&
        replaces !== edges.get(step.target)?.replaces
      )
        return "ClickHouse cannot change APPEND in place. Drop the view and create it again.";
      const edge: WrittenEdge = {
        destination,
        ...(!refresh && { source }),
        replaces,
      };
      // Whichever of the two views comes first.
      for (const [name, other] of edges) {
        if (name === step.target) continue;
        const reason =
          conflict(step.target, edge, name, other) ??
          conflict(name, other, step.target, edge);
        if (reason)
          return yield* new InvalidMigration({ path: step.path, reason });
      }
      if (replaces) {
        if (!target)
          return "No table " + destination + " exists at this point.";
        if (!target.engine.endsWith("MergeTree"))
          return "A view that replaces its table needs a MergeTree table.";
      }
      if (alters && replaces) replacing.set(step.path, { does: "change" });
      else if (replaces)
        replacing.set(step.path, {
          does: "create",
          deletes: target?.created !== migration(step.path) || !!target.written,
        });
      else if (!alters && refresh && replaced.get(step.target) === destination)
        replacing.set(step.path, { does: "append" });
      if (!alters) replaced.delete(step.target);
      if (target) target.written = true;
      edges.set(step.target, edge);
      if (refresh) {
        refreshing.set(step.path, !alters && !ast.is_create_empty);
        schedules.set(step.target, {
          path: step.path,
          dependsOn: (refresh.dependencies?.children ?? []).map((d) => d.name),
        });
      }
      const stored = new Set(
        refresh
          ? []
          : storedUses(
              ast.select,
              source,
              (table, column) => !!tables.get(table)?.columns.has(column),
            ).filter((use) => !use.startsWith("_") || !has(source, use)),
      );
      let broken: string | undefined;
      if (stored.size)
        broken =
          "A view cannot use " +
          [...stored].join(", ") +
          " on its source table " +
          source +
          ", because it reads the inserted rows instead of the stored table." +
          ([...stored].some((use) => use.startsWith("_"))
            ? " To read a virtual column of another table, write the table name before it."
            : "");
      // ClickHouse gives a view neither an EPHEMERAL column nor an ALIAS that
      // uses one, even if the insert names it. A MATERIALIZED column is stored.
      for (const name of reads.tables) {
        const table = tables.get(name);
        const missing = [...(table?.columns ?? [])]
          .filter(([, { kind }]) => kind === "EPHEMERAL")
          .flatMap(([column]) => [
            column,
            ...computedFrom(
              table!.uses.filter(
                ({ owner }) =>
                  owner && table!.columns.get(owner)?.kind === "ALIAS",
              ),
              column,
            ),
          ])
          .find((column) => reads.columns.has(column));
        if (missing)
          broken ??=
            "A view cannot read " +
            name +
            "." +
            missing +
            ", because ClickHouse does not store EPHEMERAL columns. Read a MATERIALIZED or DEFAULT column computed from it instead.";
      }
      const outputs = ast.select.list_of_selects.children[0].select.children;
      const writes = outputs.map(
        (t) => t.alias ?? (t.type === "Identifier" ? t.name : undefined),
      );
      viewLookups.set(step.target, created);
      if (stores) storedViews.add(step.target);
      activeViews.set(step.target, {
        destination,
        reads,
        writes: new Set(writes.flatMap((n) => columnsIn(n ?? ""))),
        wildcard: outputs.some((t) => t.type.endsWith("Asterisk"))
          ? new Set(aliases(ast.select))
          : undefined,
        implicit: writes.includes(undefined),
      });
      views.set(step.path, {
        source,
        ...(refresh && { refresh: true as const }),
        sources: [...reads.tables],
        stored: refresh
          ? [...reads.tables]
          : storedSources(ast.select, source, reads.tables),
        members: [...reads.members],
        destination,
        ...(broken && { broken }),
      });
      if (!alters) {
        const from = runsMaterialized.get(step.target);
        const says = yield* materializedNote(step.target, from, step.sql);
        runsMaterialized.set(step.target, yield* materializedRuns(step.sql));
        if (says) security.set(step.path, says);
      }
      return true;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof SqlSyntaxError
          ? new InvalidMigration({
              path: step.path,
              reason: syntaxError((whole ?? original).sql, error, prefix),
            })
          : error,
      ),
    );
    // Admission names unsupported clauses first. Whatever it accepts must also
    // stay inside the database, because replay runs it in this process.
    const allowed =
      verdict === true && external ? outsideDatabase(external) : verdict;
    if (allowed !== true)
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          prefix +
          (allowed ||
            (mode === "local"
              ? "Use a simple local table, supported column DDL, incremental materialized view or literal INSERT VALUES."
              : "Use a local Memory or MergeTree table, supported column DDL, incremental materialized view with TO, or literal INSERT VALUES.")),
      });
  }
  views.unmet = unmetSchedule(schedules, removed);
  // Its outcome could not be proved if its reply was lost, so it is not sent.
  for (const { path } of noop)
    if (steps.every((step) => step.path !== path || noop.has(step)))
      absent.add(path);
  return views;
});
export const validateReplay = (steps: MigrationSteps) =>
  plainSteps(steps).pipe(
    Effect.flatMap((plain) => validate(plain, "local")),
    Effect.withSpan("Replay.validate"),
  );
export const validateDeployment = (steps: MigrationSteps) =>
  plainSteps(steps).pipe(
    Effect.flatMap((plain) => validate(plain, "live")),
    Effect.tap((views) => replicatedState(steps, views.rewrites)),
  );
