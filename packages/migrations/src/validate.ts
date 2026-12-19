import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { InvalidMigration, type MigrationSteps } from "./source.ts";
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
const localTable = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    select: Schema.optional(Schema.Never),
    storage: Schema.Struct({
      engine: Schema.Struct({
        name: Schema.Literals(["MergeTree", "Memory", "ReplacingMergeTree"]),
        arguments: Schema.optional(
          Schema.Struct({ children: Schema.Tuple([identifier]) }),
        ),
      }),
      order_by: Schema.optional(orderKey),
      partition_by: Schema.optional(Schema.Never),
      primary_key: Schema.optional(Schema.Never),
      sample_by: Schema.optional(Schema.Never),
      ttl_table: Schema.optional(Schema.Never),
    }),
    columns_list: Schema.Struct({
      columns: Schema.Struct({
        children: Schema.Array(
          Schema.Struct({
            type: Schema.Literal("ColumnDeclaration"),
            default_specifier: Schema.optional(Schema.Never),
          }),
        ),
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
      ["MergeTree", "Memory", "ReplacingMergeTree", "tuple"].includes(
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
          col_decl: Schema.Struct({
            data_type: Schema.Struct({
              type: Schema.Literals(["DataType", "TupleDataType"]),
            }),
            default_specifier: Schema.optional(Schema.Never),
          }),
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
  tables: Schema.Struct({ children: Schema.Tuple([sourceTable]) }),
});
const incrementalView = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    database: Schema.Literal(""),
    table: Schema.String,
    is_materialized_view: Schema.Literal(true),
    is_populate: Schema.Literal(false),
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

// Fail closed on table functions, refresh strategies, nested queries and
// unreviewed expressions. Dependencies come from the tree, never SQL text.
const viewNodes = new Set([
  "CreateQuery",
  "ViewTargets",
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
function safeView(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if ("type" in value) {
    if (!viewNodes.has(String(value.type))) return false;
    if (
      value.type === "Function" &&
      !(
        "name" in value &&
        ["count", "sum", "min", "max", "toDate"].includes(String(value.name))
      )
    )
      return false;
  }
  return Object.values(value).every(safeView);
}

const validate = Effect.fn("Migration.validate")(function* (
  steps: MigrationSteps,
  mode: "local" | "live",
) {
  const views = new Map<string, { source: string; destination: string }>();
  for (const step of steps) {
    if (!localName(step.target))
      return yield* new InvalidMigration({
        path: step.path,
        reason: "Expected a local table name",
      });
    const allowed = yield* Effect.gen(function* () {
      if (step.kind === "insert") return step.literalSeed;
      const ast = yield* parseSql(step.sql);
      if (step.kind === "create")
        return (
          localTable(ast) &&
          (!ast.storage.engine.arguments ||
            ast.storage.engine.name === "ReplacingMergeTree") &&
          ast.table === step.target &&
          simpleNodes(ast)
        );
      if (step.kind === "addColumn")
        return (
          addColumn(ast) && ast.table === step.target && simpleNodes(ast, true)
        );
      if (
        step.kind === "renameColumn" ||
        step.kind === "dropColumn" ||
        step.kind === "dropView"
      )
        return true;
      if (!incrementalView(ast) || ast.table !== step.target || !safeView(ast))
        return false;
      const source =
        ast.select.list_of_selects.children[0].tables.children[0]
          .table_expression.database_and_table_name.name;
      const destination = ast.targets.targets[0].table_name;
      if (
        !localName(source) ||
        !localName(destination) ||
        destination !== step.destination
      )
        return false;
      views.set(step.path, { source, destination: step.destination });
      return true;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof SqlSyntaxError
          ? new InvalidMigration({ path: step.path, reason: error.message })
          : error,
      ),
    );
    if (!allowed)
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          mode === "local"
            ? "Unsupported embedded replay. Use a simple local table, plain ADD COLUMN, single-source view or literal INSERT VALUES."
            : "Unsupported deployment SQL. Use a local Memory or MergeTree table, plain ADD COLUMN, single-source materialized view with TO, or literal INSERT VALUES.",
      });
  }
  return views;
});
export const validateReplay = (steps: MigrationSteps) =>
  validate(steps, "local").pipe(Effect.withSpan("Replay.validate"));
export const validateDeployment = (steps: MigrationSteps) =>
  validate(steps, "live");
