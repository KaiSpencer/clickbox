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
        name: Schema.Literals(["MergeTree", "Memory"]),
        arguments: Schema.optional(Schema.Never),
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
function simpleNodes(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (
    "type" in value &&
    ![
      "CreateQuery",
      "Identifier",
      "Storage",
      "Columns definition",
      "ColumnDeclaration",
      "DataType",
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
      ["MergeTree", "Memory", "tuple"].includes(String(value.name))
    )
  )
    return false;
  return Object.values(value).every(simpleNodes);
}

export const validateReplay = Effect.fn("Replay.validate")(function* (
  steps: MigrationSteps,
) {
  for (const step of steps) {
    if (
      !/^[a-z_]\w*$/i.test(step.target) ||
      step.target === "_clickbox_migrations"
    )
      return yield* new InvalidMigration({
        path: step.path,
        reason: "Expected a local table name",
      });
    const allowed = yield* (
      step.kind === "insert"
        ? Effect.succeed(step.literalSeed)
        : parseSql(step.sql).pipe(
            Effect.map(
              (ast) =>
                localTable(ast) &&
                ast.table === step.target &&
                simpleNodes(ast),
            ),
          )
    ).pipe(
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
          "Expected an unqualified Memory or MergeTree CREATE TABLE or literal INSERT VALUES",
      });
  }
});
