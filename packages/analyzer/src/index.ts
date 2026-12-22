import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import {
  AnalysisEngine,
  DatabaseError,
  isSchemaReason,
  isValueReason,
} from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  countChoices,
  describeChoice,
  findChoices,
  listChoices,
  maxChoices,
  type Choice,
} from "./choices.ts";
import { inspectQuery } from "./query.ts";
import {
  definition,
  insertFields,
  descriptionRequest,
  supportsResult,
  validNames,
  type Fields,
} from "clickbox/sql";

export class InvalidQuery extends Schema.TaggedError<InvalidQuery>()(
  "InvalidQuery",
  {
    cause: Schema.Unknown,
    // ClickHouse found the mistake.
    schema: Schema.optional(Schema.Boolean),
    mismatch: Schema.optional(
      Schema.Struct({
        column: Schema.String,
        declared: Schema.String,
        expected: Schema.String,
      }),
    ),
  },
) {}
const decodeDescription = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String.check(
        Schema.makeFilter(
          (type) =>
            supportsResult(type) || "Unsupported ClickHouse type: " + type,
        ),
      ),
    }),
  ).check(
    Schema.makeFilter(
      (fields) =>
        validNames(fields.map((f) => f.name)) ||
        "Invalid or duplicate result columns",
    ),
  ),
);

const analyzeInsert = Effect.fn("Analyzer.insert")(function* (
  insert: Extract<ReturnType<typeof inspectQuery>, { table: string }>,
) {
  const db = yield* AnalysisEngine;
  const rows = yield* db.rows("DESCRIBE TABLE `" + insert.table + "`", {});
  const fields = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.String,
        default_type: Schema.String,
      }),
    ),
  )(rows);
  const row = yield* Effect.try({
    try: () => insertFields(insert.table, insert.columns, fields),
    catch: (cause) =>
      new InvalidQuery({
        cause: cause instanceof Error ? cause.message : cause,
      }),
  });
  for (const { column, type } of insert.bindings ?? []) {
    const expected = row[column]!;
    if (definition(expected).sql !== definition(type).sql)
      return yield* new InvalidQuery({
        mismatch: {
          column: insert.table + "." + column,
          declared: type,
          expected,
        },
        cause:
          insert.table +
          "." +
          column +
          " expects " +
          expected +
          ", got " +
          type,
      });
  }
  return {
    params: insert.params,
    row: insert.kind === "insert" ? row : {},
    kind: insert.kind,
  };
});
const isImport = Schema.is(
  Schema.Struct({
    type: Schema.Literals(["SelectWithUnionQuery", "InsertQuery"]),
  }),
);

export const analyze = (sql: string) =>
  parseSql(sql).pipe(Effect.flatMap((tree) => analyzeParsed(sql, tree)));

// Other statements only need syntax diagnostics in the editor.
export const prepareDiagnostic = (sql: string) =>
  parseSql(sql).pipe(
    Effect.map((tree) =>
      isImport(tree) ? analyzeParsed(sql, tree) : undefined,
    ),
  );

const analyzeParsed = Effect.fn("Analyzer.analyze")(function* (
  sql: string,
  tree: unknown,
) {
  const db = yield* AnalysisEngine;
  if (!isImport(tree))
    return yield* new SqlSyntaxError({
      message: "Expected a SELECT query or typed INSERT",
      start: 0,
      length: 0,
    });
  const statement = yield* Effect.try({
    try: () => inspectQuery(sql, tree, db.disabledFunctions),
    catch: (cause) => new InvalidQuery({ cause }),
  });
  if (statement.kind !== "query") return yield* analyzeInsert(statement);
  const { text, params } = statement;
  const samples = db.samples ?? {};
  for (const [key, type] of Object.entries(params)) {
    if (
      type === "Identifier" &&
      (!Object.hasOwn(samples, key) || !definition(type).accepts(samples[key]))
    )
      return yield* new InvalidQuery({
        cause:
          "Column Identifier requires a representative name in CLICKBOX_SAMPLES for " +
          key,
      });
  }
  const describe = (choice: Choice) => {
    const request = descriptionRequest(text, params, { ...samples, ...choice });
    return db.rows(request.query, request.query_params, request.http);
  };
  const { rows, varies } = yield* describeChoices(
    findChoices(tree, params),
    params,
    samples,
    describe,
  );
  const fields = yield* decodeDescription(rows);
  const row = Object.fromEntries(fields.map(({ name, type }) => [name, type]));
  const dynamic = statement.dynamic || varies || undefined;
  return { params, row, kind: "query" as const, dynamic };
});

// Describe the query once for each combination of the values that decide a
// branch, and name the values that cause a mistake.
const describeChoices = Effect.fn("Analyzer.choices")(function* (
  { values, inBranches }: ReturnType<typeof findChoices>,
  params: Fields,
  samples: Readonly<Fields>,
  describe: (choice: Choice) => Effect.Effect<unknown[], DatabaseError>,
) {
  const count = countChoices(values);
  if (count > maxChoices)
    return yield* new InvalidQuery({
      cause:
        `Too many combinations to check: the values of ${[...values.keys()].join(", ")} choose branches of if, multiIf or CASE in ${count} ways, and the limit is ${maxChoices}. ` +
        "Use fewer of these parameters or names in one query",
    });
  const choices = listChoices(values);
  const usual: Choice = Object.fromEntries(
    [...values].map(([name, list]) => [
      name,
      Object.hasOwn(samples, name) ? samples[name]! : list[0]!,
    ]),
  );
  const first = yield* Effect.result(describe(usual));
  // Nothing else to try, or a failure that has nothing to do with the schema.
  if (
    first._tag === "Failure" &&
    (count === 1 || !isSchemaReason(first.failure.reason ?? ""))
  )
    return yield* first.failure;
  const others = yield* Effect.forEach(
    choices.filter((choice) =>
      Object.keys(choice).some((name) => choice[name] !== usual[name]),
    ),
    (choice) =>
      // Let the editor answer other requests between two of these.
      Effect.yieldNow.pipe(
        Effect.andThen(describe(choice)),
        Effect.map((rows) => ({ choice, rows, reason: undefined })),
        Effect.catch((error) =>
          error.reason &&
          (isSchemaReason(error.reason) || isValueReason(error.reason))
            ? Effect.succeed({ choice, rows: undefined, reason: error.reason })
            : Effect.fail(error),
        ),
      ),
    { concurrency: 8 },
  );
  const mistake = (choice: Choice, reason: string) =>
    new InvalidQuery({
      cause: reason + " when " + describeChoice(choice, params),
      schema: true,
    });
  if (first._tag === "Failure")
    // The same mistake for every value is not about the values.
    return yield* others.some((other) => other.rows)
      ? mistake(usual, first.failure.reason!)
      : first.failure;

  // A sample stands in for the real value of every other parameter, so it can
  // fail in a branch that is correct. '' is not a number, a date or a time zone.
  const sampled = Object.keys(params).filter(
    (name) => !values.has(name) && !Object.hasOwn(samples, name),
  );
  const textInBranch = sampled.some(
    (name) => inBranches.has(name) && /\bString\b/.test(params[name]!),
  );
  const excused = (reason: string) =>
    isValueReason(reason)
      ? sampled.length > 0 || limits.has(reason)
      : textInBranch && textReasons.has(reason);
  for (const { choice, reason } of others)
    if (reason && !excused(reason)) return yield* mistake(choice, reason);
  const rows = first.success;
  const shape = JSON.stringify(rows);
  return {
    rows,
    varies: others.some(
      (other) => other.rows && JSON.stringify(other.rows) !== shape,
    ),
  };
});
const limits = new Set([
  "INCORRECT_RESULT_OF_SCALAR_SUBQUERY",
  "MEMORY_LIMIT_EXCEEDED",
  "TIMEOUT_EXCEEDED",
  "TOO_MANY_BYTES",
  "TOO_MANY_ROWS",
]);
// ClickHouse also uses these when it can't read text as the type it needs.
const textReasons = new Set([
  "ILLEGAL_TYPE_OF_ARGUMENT",
  "SYNTAX_ERROR",
  "TYPE_MISMATCH",
]);
