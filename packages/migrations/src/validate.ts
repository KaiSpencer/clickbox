import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { InvalidMigration } from "./changes.ts";
import type { MigrationSteps } from "./source.ts";
import { editorTokens, literal, widening } from "./model.ts";
import {
  breaksView,
  keyColumns,
  outside,
  queryReads,
  trigger,
  type ViewFacts,
} from "./facts.ts";
import { parserLimit, tableClauses, viewClauses } from "./rejection.ts";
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
const identifier = Schema.Struct({ type: Schema.Literal("Identifier") });
const orderKey = Schema.Union([
  identifier,
  Schema.Struct({
    type: Schema.Literal("Function"),
    name: Schema.Literal("tuple"),
    arguments: Schema.Struct({
      children: Schema.optional(Schema.Array(identifier)),
    }),
  }),
]);
const partitionKey = Schema.Union([
  orderKey,
  Schema.Struct({
    type: Schema.Literal("Function"),
    name: Schema.Literals(["toYYYYMM", "toYYYYMMDD", "toDate"]),
    arguments: Schema.Struct({ children: Schema.Tuple([identifier]) }),
  }),
]);
const engines = ["MergeTree", "Memory", "ReplacingMergeTree"] as const;
const localTable = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    if_not_exists: Schema.Boolean,
    select: Schema.optional(Schema.Never),
    storage: Schema.Struct({
      engine: Schema.Struct({
        name: Schema.Literals(engines),
        arguments: Schema.optional(
          Schema.Struct({ children: Schema.Tuple([identifier]) }),
        ),
      }),
      order_by: Schema.optional(orderKey),
      partition_by: Schema.optional(partitionKey),
      primary_key: Schema.optional(orderKey),
      sample_by: Schema.optional(Schema.Never),
      ttl_table: Schema.optional(Schema.Never),
    }),
    columns_list: Schema.Struct({
      columns: Schema.Struct({
        children: Schema.Array(declaration),
      }),
    }),
  }),
);

// Disallow nested expressions even in clauses that the schema above doesn't
// inspect (e.g. constraints, TTLs, projections or table functions).
function simpleNodes(value: unknown, alter = false): boolean {
  if (!value || typeof value !== "object") return true;
  if (
    "type" in value &&
    !(
      alter &&
      (value.type === "AlterQuery" || value.type === "AlterCommand")
    ) &&
    ![
      "CreateQuery",
      "Identifier",
      "Storage",
      "SetQuery",
      "Columns definition",
      "ColumnDeclaration",
      "DataType",
      "TupleDataType",
      "ExpressionList",
      "Literal",
      "Function",
    ].includes(String(value.type))
  )
    return false;
  if (
    "type" in value &&
    value.type === "Function" &&
    !(
      "name" in value &&
      [...engines, "tuple", "toYYYYMM", "toYYYYMMDD", "toDate"].includes(
        String(value.name),
      )
    )
  )
    return false;
  return Object.values(value).every((child) => simpleNodes(child, alter));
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

const sourceTable = Schema.Struct({
  table_expression: Schema.Struct({
    database_and_table_name: Schema.Struct({
      type: Schema.Literal("TableIdentifier"),
      name: Schema.String,
    }),
  }),
});
const singleSource = Schema.Struct({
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
  tables: Schema.Struct({ children: Schema.Tuple([sourceTable]) }),
});
const incrementalView = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    is_materialized_view: Schema.Literal(true),
    is_populate: Schema.Literal(false),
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
        children: Schema.Tuple([singleSource]),
      }),
    }),
  }),
);

export const viewDefiner = (ast: unknown) =>
  incrementalView(ast) ? ast.sql_security?.definer?.username.name : undefined;

// Fail closed on table functions, refresh strategies, nested queries and
// unreviewed expressions. Dependencies come from the tree, never SQL text.
const viewNodes = new Set([
  "CreateQuery",
  "ViewTargets",
  "SQLSecurity",
  "UserNameWithHost",
  "Columns definition",
  "ColumnDeclaration",
  "DataType",
  "TupleDataType",
  "SelectWithUnionQuery",
  "ExpressionList",
  "SelectQuery",
  "TablesInSelectQuery",
  "TablesInSelectQueryElement",
  "TableExpression",
  "TableIdentifier",
  "Identifier",
  "Literal",
  "Function",
]);
const safeViewNode = (value: object) =>
  !("type" in value) ||
  (viewNodes.has(String(value.type)) &&
    (value.type !== "Function" ||
      ("name" in value &&
        ["count", "sum", "min", "max", "toDate"].includes(
          String(value.name),
        ))));
function safeView(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  return safeViewNode(value) && Object.values(value).every(safeView);
}

const refusedTable = (ast: unknown) =>
  unsupported(
    tableClauses(ast, {
      nodes: simpleNodes,
      engines,
      key: Schema.is(orderKey),
      partition: Schema.is(partitionKey),
    }),
  );
const refusedView = (ast: unknown) =>
  unsupported(viewClauses(ast, { node: safeViewNode, source: localName }));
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
};
type ColumnState = { type: string; value?: string };
const validate = Effect.fn("Migration.validate")(function* (
  steps: MigrationSteps,
  mode: "local" | "live",
) {
  const rewrites = new Set<string>();
  const views = Object.assign(new Map<string, ViewEdges>(), { rewrites });
  const activeViews = new Map<string, ViewFacts>();
  const tables = new Map<
    string,
    { engine: string; keys: Set<string>; columns: Map<string, ColumnState> }
  >();

  const prefix =
    mode === "local"
      ? "Unsupported embedded replay. "
      : "Unsupported deployment SQL. ";
  const refusedByParser = (message: string) => {
    const limit = parserLimit(message);
    return limit ? prefix + limit : message;
  };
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
      if (step.kind === "create" || step.kind === "addColumn") {
        const columns =
          step.kind === "create" &&
          localTable(ast) &&
          (!ast.storage.engine.arguments ||
            ast.storage.engine.name === "ReplacingMergeTree")
            ? ast.columns_list.columns.children
            : step.kind === "addColumn" && addColumn(ast)
              ? [ast.command_list.children[0].col_decl]
              : undefined;
        if (
          !columns ||
          typeof ast !== "object" ||
          !("table" in ast) ||
          ast.table !== step.target ||
          !simpleNodes(ast, step.kind === "addColumn")
        )
          return refusedTable(ast);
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
        if (step.kind === "create" && localTable(ast)) {
          if (tables.has(step.target))
            return (
              ast.if_not_exists ||
              "Table " + step.target + " already exists at this point."
            );
          tables.set(step.target, {
            engine: ast.storage.engine.name,
            keys: keyColumns(ast.storage),
            columns: types,
          });
        } else {
          // IN table compares every column, so the query stops working once
          // the table has another one.
          for (const [name, view] of activeViews)
            if (breaksView(view, step.target, undefined, true))
              return yield* dependentView(step.path, name);
          for (const [name, type] of types) {
            if (table?.columns.has(name))
              return (
                (addColumn(ast) &&
                  ast.command_list.children[0].if_not_exists) ||
                "Column " +
                  step.target +
                  "." +
                  name +
                  " already exists at this point."
              );
            table?.columns.set(name, type);
          }
        }
        return true;
      }
      if (step.kind !== "view") {
        for (const [name, v] of activeViews)
          if (breaksView(v, step.target, step.column))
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
        if (table?.keys.has(step.column))
          return (
            "Column " +
            column +
            " is used by the table's engine, sorting key or partition key."
          );
        if (step.kind === "modifyColumn") {
          const previous = table?.columns.get(step.column);
          if (!table || !previous)
            return "No column " + column + " exists at this point.";
          if (!/^(String|U?Int(8|16|32|64))$/.test(previous.type))
            return (
              "MODIFY COLUMN supports String and integer columns. " +
              column +
              " is " +
              previous.type +
              "."
            );
          if (!step.dataType) {
            delete previous.value;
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
        if (step.kind === "renameColumn" && table)
          table.columns.set(
            step.to,
            table.columns.get(step.column) ?? { type: "" },
          );
        table?.columns.delete(step.column);
        return true;
      }
      if (!incrementalView(ast) || ast.table !== step.target || !safeView(ast))
        return refusedView(ast);
      const reads = queryReads(ast.select);
      const source = trigger(ast.select);
      const destination = ast.targets.targets[0].table_name;
      if (
        !source ||
        ![...reads.tables].every(localName) ||
        !localName(destination)
      )
        return refusedView(ast);
      if (destination !== step.destination)
        return "Write the TO table name without quotes.";
      const outputs = ast.select.list_of_selects.children[0].select.children;
      const writes = outputs.map(
        (t) =>
          t.alias ??
          (t.type === "Identifier" ? t.name?.split(".").at(-1) : undefined),
      );
      activeViews.set(step.target, {
        destination,
        reads,
        writes: new Set(writes.filter((n) => n !== undefined)),
        implicit: writes.includes(undefined),
      });
      views.set(step.path, {
        source,
        sources: [...reads.tables],
        members: [...reads.members],
        destination: step.destination,
      });
      return true;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof SqlSyntaxError
          ? new InvalidMigration({
              path: step.path,
              reason: refusedByParser(error.message),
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
              ? "Use a simple local table, supported column DDL, single-source view or literal INSERT VALUES."
              : "Use a local Memory or MergeTree table, supported column DDL, single-source materialized view with TO, or literal INSERT VALUES.")),
      });
  }
  return views;
});
export const validateReplay = (steps: MigrationSteps) =>
  validate(steps, "local").pipe(Effect.withSpan("Replay.validate"));
export const validateDeployment = (steps: MigrationSteps) =>
  validate(steps, "live");
