import { AnalysisEngine, Database, DatabaseError } from "@clickbox/core";
import { MigrationJournal } from "./journal.ts";
import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { applySteps, type ExecutionUncertain } from "./index.ts";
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
    const allowed = yield* (
      step.kind === "insert"
        ? Effect.succeed(step.literalSeed)
        : parseSql(step.sql).pipe(
            Effect.map((ast) => localTable(ast) && simpleNodes(ast)),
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
          "Automatic replay supports simple MergeTree or Memory tables and literal INSERT VALUES. Use CLICKBOX_URL for live analysis.",
      });
  }
});

// Only known deterministic SQL failures belong to the snapshot. An unknown
// error (including native startup, disk or memory pressure) must be retryable.
const schemaErrors = new Set([
  16, // NO_SUCH_COLUMN_IN_TABLE
  44, // ILLEGAL_COLUMN
  47, // UNKNOWN_IDENTIFIER
  50, // UNKNOWN_TYPE
  53, // TYPE_MISMATCH
  57, // TABLE_ALREADY_EXISTS
  60, // UNKNOWN_TABLE
  62, // SYNTAX_ERROR
  81, // UNKNOWN_DATABASE
]);

function replayFailure(error: ExecutionUncertain) {
  const cause =
    error.cause instanceof DatabaseError ? error.cause.cause : error.cause;
  const reason = String(cause);
  if (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "CHDB_QUERY"
  ) {
    // chDB 3.6 can omit clickhouseCode on native query errors.
    const code =
      ("clickhouseCode" in cause ? cause.clickhouseCode : undefined) ??
      Number(/^Query failed: Code: (\d+)\./.exec(cause.message)?.[1]);
    if (typeof code === "number" && schemaErrors.has(code)) {
      return new InvalidMigration({ path: error.path, reason });
    }
  }
  return new Error(error.path + ": " + reason);
}

export const localAnalysis = (steps: MigrationSteps) =>
  Layer.unwrap(
    Effect.gen(function* () {
      // Validate before acquiring native resources or executing any statements.
      yield* validateReplay(steps);
      return Layer.effect(AnalysisEngine)(
        Effect.gen(function* () {
          const db = yield* Database;
          yield* applySteps(steps).pipe(
            Effect.catchTag("ExecutionUncertain", (error) =>
              Effect.fail(replayFailure(error)),
            ),
          );
          yield* db.command("SET readonly = 1");
          return { rows: db.rows };
        }),
      ).pipe(Layer.provide([Database.chdb, MigrationJournal.memory]));
    }),
  );
