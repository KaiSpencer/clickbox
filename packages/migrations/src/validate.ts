import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { InvalidMigration } from "./changes.ts";
import type { MigrationSteps } from "./source.ts";
import {
  defaultExpressions,
  describe,
  editorTokens,
  integer,
  literal,
  widening,
} from "./model.ts";
import { defaultMisfit, readLiteral } from "./literals.ts";
import {
  columnsIn,
  breaksView,
  renameBreaksView,
  startsWriting,
  aliases,
  computedFrom,
  storedUses,
  type Wildcard,
  columnUses,
  keyColumns,
  names,
  outside,
  queryReads,
  trigger,
  type ColumnUse,
  type ViewFacts,
} from "./facts.ts";
import {
  alterClauses,
  createClauses,
  syntaxError,
  viewClauses,
} from "./rejection.ts";
const declaration = Schema.Struct({
  type: Schema.Literal("ColumnDeclaration"),
  name: Schema.String,
  data_type: Schema.Struct({
    type: Schema.Literals(["DataType", "TupleDataType"]),
    name: Schema.optional(Schema.String),
  }),
  null_modifier: Schema.optional(Schema.Boolean),
  default_specifier: Schema.optional(Schema.Literal("DEFAULT")),
  default_expression: Schema.optional(
    Schema.Struct({ type: Schema.Literal("Literal") }),
  ),
  // A column TTL deletes stored values, like the table TTL rejected below.
  ttl: Schema.optional(Schema.Never),
});
// This is an admission policy for trusted projects, not a SQL sandbox.
// Inspect the upstream AST but always send the original statement to chDB.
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
        children: Schema.Array(
          Schema.Struct({
            type: Schema.Literal("ColumnDeclaration"),
            name: Schema.String,
            data_type: Schema.optional(
              Schema.Struct({ name: Schema.optional(Schema.String) }),
            ),
            null_modifier: Schema.optional(Schema.Boolean),
            default_specifier: Schema.optional(Schema.String),
          }),
        ),
      }),
    }),
  }),
);

// ADD COLUMN still accepts only simple declarations. Disallow expressions
// even in clauses that the schema above doesn't inspect.
const simpleTypes = new Set([
  "AlterQuery",
  "AlterCommand",
  "Identifier",
  "ColumnDeclaration",
  "DataType",
  "TupleDataType",
  "ExpressionList",
  "Literal",
]);
function simpleNodes(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if ("type" in value && !simpleTypes.has(String(value.type))) return false;
  return Object.values(value).every(simpleNodes);
}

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
// The shape of an incremental view. viewClauses then refuses, by name,
// anything inside it that has not been reviewed.
const incrementalView = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    is_materialized_view: Schema.Literal(true),
    is_populate: Schema.Literal(false),
    is_create_empty: Schema.Literal(false),
    refresh_strategy: Schema.optional(Schema.Never),
    sql_security: Schema.optional(
      Schema.Struct({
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
      }),
    ),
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

export const viewDefiner = (ast: unknown) =>
  incrementalView(ast) ? ast.sql_security?.definer?.username.name : undefined;

const refusedTable = (ast: unknown) => unsupported(createClauses(ast, engines));
const refusedColumn = (ast: unknown) =>
  unsupported(alterClauses(ast, { nodes: simpleNodes }));
const refusedView = (ast: unknown) => unsupported(viewClauses(ast, localName));
// An empty list falls back to the general description of supported SQL.
const unsupported = (clauses: string) =>
  clauses ? "Not supported: " + clauses + "." : false;

const dependentView = (path: string, view: string) =>
  new InvalidMigration({
    path,
    reason:
      "Dependent materialized view " +
      view +
      " must be removed or replaced first. Pause ingestion, remove the view in a separate migration or update its definition with --preserve-history --allow-destructive, then recreate it after the edit.",
  });

export type ViewEdges = {
  // The table whose inserts run the view.
  source: string;
  // Every table the query reads, including the source.
  sources: readonly string[];
  // Names after IN, which may be tables or columns.
  members: readonly string[];
  destination: string;
  // Why inserts through the view fail, although ClickHouse creates it. An
  // applied migration can hold such a view, and a later one must be able to
  // drop it, so checkViewWrites decides when this is an error.
  broken?: string;
};
// kind is MATERIALIZED, ALIAS or EPHEMERAL.
type ColumnState = { type: string; value?: string; kind?: string };
const validate = Effect.fn("Migration.validate")(function* (
  steps: MigrationSteps,
  mode: "local" | "live",
) {
  const rewrites = new Set<string>();
  const views = Object.assign(new Map<string, ViewEdges>(), { rewrites });
  const activeViews = new Map<string, ViewFacts & Wildcard>();
  const tables = new Map<
    string,
    {
      engine: string;
      keys: Set<string>;
      columns: Map<string, ColumnState>;
      uses: readonly ColumnUse[];
    }
  >();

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
  for (const step of steps) {
    if (!localName(step.target))
      return yield* new InvalidMigration({
        path: step.path,
        reason: "Expected a local table name",
      });
    let external: string | undefined;
    const verdict = yield* Effect.gen(function* () {
      if (step.kind === "insert")
        return (
          step.literalSeed ||
          "INSERT needs an unqualified table and literal VALUES rows."
        );
      const ast = yield* parseSql(step.sql);
      external = outside(ast);
      const table = tables.get(step.target);
      if (step.kind === "dropView") {
        activeViews.delete(step.target);
        return true;
      }
      if (step.kind === "create") {
        const refused = refusedTable(ast);
        if (refused || !tableShape(ast) || ast.table !== step.target)
          return refused;
        const tokens = yield* editorTokens(step.sql);
        const { defaults } = describe(tokens);
        const written = defaultExpressions(tokens);
        // Match expressions to columns by their order, because a name can be
        // written in several ways. An unquoted clause name breaks the count.
        const matched =
          written.length ===
          ast.columns_list.columns.children.filter((c) => c.default_specifier)
            .length;
        const columns = new Map<string, ColumnState>();
        for (const col of ast.columns_list.columns.children) {
          const type = col.null_modifier
            ? "Nullable"
            : (col.data_type?.name ?? "");
          const state: ColumnState = { type };
          columns.set(col.name, state);
          if (col.default_specifier && col.default_specifier !== "DEFAULT")
            state.kind = col.default_specifier;
          const expression = col.default_specifier
            ? written.shift()
            : undefined;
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
        if (tables.has(step.target))
          return (
            ast.if_not_exists ||
            "Table " + step.target + " already exists at this point."
          );
        tables.set(step.target, {
          engine: ast.storage.engine.name,
          keys: keyColumns(ast.storage),
          columns,
          uses: columnUses(ast),
        });
        return true;
      }
      if (step.kind === "addColumn") {
        if (!addColumn(ast) || ast.table !== step.target || !simpleNodes(ast))
          return refusedColumn(ast);
        const columns = [ast.command_list.children[0].col_decl];
        const tokens = yield* editorTokens(step.sql);
        const defaults = tokens.flatMap((t, i) =>
          t.word && t.text.toUpperCase() === "DEFAULT" ? [i + 1] : [],
        );
        const types = new Map<string, ColumnState>();
        for (const col of columns) {
          const type = col.null_modifier
            ? "Nullable"
            : (col.data_type.name ?? "");
          const state: ColumnState = { type };
          types.set(col.name, state);
          if (col.default_specifier) {
            const pos = defaults.shift();
            if (
              !col.default_expression ||
              pos === undefined ||
              !literal(
                type,
                tokens.slice(pos, pos + (tokens[pos]?.text === "-" ? 2 : 1)),
              )
            )
              return (
                "DEFAULT for " +
                col.name +
                " must be a quoted String or an in-range integer literal on a matching type."
              );
            if (type !== "String")
              state.value = BigInt(
                tokens
                  .slice(pos, pos + (tokens[pos]?.text === "-" ? 2 : 1))
                  .map((t) => t.text)
                  .join(""),
              ).toString();
          }
        }
        if (defaults.length)
          return "Quote names spelled DEFAULT with backticks.";
        for (const name of types.keys())
          if (table?.columns.has(name))
            return (
              ast.command_list.children[0].if_not_exists ||
              "Column " +
                step.target +
                "." +
                name +
                " already exists at this point."
            );
        // Some queries stop working once the table has another column.
        for (const [name, view] of activeViews)
          for (const column of types.keys())
            if (
              breaksView(view, step.target, column, true) ||
              startsWriting(view, step.target, column, has, returned)
            )
              return yield* dependentView(step.path, name);
        for (const [name, type] of types) table?.columns.set(name, type);
        return true;
      }
      if (step.kind !== "view") {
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
            return yield* dependentView(step.path, name);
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
        if ([...(table?.keys ?? [])].some((key) => names(key, step.column)))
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
              [...use.columns].some((c) => names(c, step.column))),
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
          const valueTokens = tokens.slice(8).filter((t) => t.text !== ";");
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
        } else
          table.uses = table.uses.filter((use) => use.owner !== step.column);
        table.columns.delete(step.column);
        return true;
      }
      const refused = refusedView(ast);
      if (refused || !incrementalView(ast) || ast.table !== step.target)
        return refused;
      const reads = queryReads(ast.select);
      const source = trigger(ast.select);
      const destination = ast.targets.targets[0].table_name;
      if (!source) return "A view needs a table as its first source.";
      if (destination !== step.destination)
        return "Write the TO table name without quotes.";
      // IF NOT EXISTS would keep the old query without saying so.
      for (const known of [activeViews, tables])
        if (known.has(step.target))
          return step.target + " already exists at this point.";
      const nested = [...reads.tables, ...reads.members, destination].find(
        (t) => activeViews.has(t),
      );
      if (nested)
        return "Name a table instead of the materialized view " + nested + ".";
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
      const stored = new Set(
        storedUses(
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
        sources: [...reads.tables],
        members: [...reads.members],
        destination: step.destination,
        ...(broken && { broken }),
      });
      return true;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof SqlSyntaxError
          ? new InvalidMigration({
              path: step.path,
              reason: syntaxError(step.sql, error, prefix),
            })
          : error,
      ),
    );
    // Admission names unsupported clauses first. Whatever it accepts must also
    // stay inside the database, because replay runs it in this process.
    const allowed =
      verdict === true && external
        ? "Migrations cannot reach outside their database: " + external + "."
        : verdict;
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
  return views;
});
export const validateReplay = (steps: MigrationSteps) =>
  validate(steps, "local").pipe(Effect.withSpan("Replay.validate"));
export const validateDeployment = (steps: MigrationSteps) =>
  validate(steps, "live");
