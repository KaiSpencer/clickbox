import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine, DatabaseError, isSchemaReason } from "@clickbox/core";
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
  const { fields, varies } = yield* describeChoices(
    findChoices(tree, params),
    params,
    samples,
    describe,
  );
  const row = Object.fromEntries(fields.map(({ name, type }) => [name, type]));
  const dynamic = statement.dynamic || varies || undefined;
  return { params, row, kind: "query" as const, dynamic };
});

// Describe the query once for each combination of the values that decide a
// branch, and name the values that cause a mistake.
const describeChoices = Effect.fn("Analyzer.choices")(function* (
  { values, reached }: ReturnType<typeof findChoices>,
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
  if (count === 1) {
    const fields = yield* decodeDescription(yield* describe({}));
    return { fields, varies: false };
  }
  const attempt = (choice: Choice) =>
    // Let the editor answer other requests between two of these.
    Effect.yieldNow.pipe(
      Effect.andThen(describe(choice)),
      Effect.map((rows) => ({ choice, rows, error: undefined })),
      Effect.catch((error) =>
        error.reason && !unavailable.has(error.reason)
          ? Effect.succeed({ choice, rows: undefined, error })
          : Effect.fail(error),
      ),
    );
  const results = yield* Effect.forEach(listChoices(values), attempt, {
    concurrency: 8,
  });
  const [first] = results;
  // The same mistake for every value is not about the values.
  if (
    first?.error &&
    results.every(({ error }) => error?.reason === first.error.reason)
  )
    return yield* first.error;

  // A sample stands in for the real value of every other parameter, so it can
  // fail in a branch that is correct. '' is not a number, a type or a time zone.
  const sampled = Object.keys(params).filter(
    (name) => !values.has(name) && !Object.hasOwn(samples, name),
  );
  const usual = results.find(({ choice }) =>
    Object.entries(choice).every(([name, value]) => {
      if (!Object.hasOwn(samples, name)) return value === values.get(name)![0];
      const sample = samples[name]!;
      return definition(params[name]!).sql.includes("Bool")
        ? value ===
            (/^(?:1|t|true|y|yes|on|enabled?)$/i.test(sample) ? "1" : "0")
        : value === sample;
    }),
  )?.choice;
  const retried: { choice: Choice; rows: unknown[] }[] = [];
  // Find a mistake that the samples can't have caused. Other samples can get
  // past the first error, to another one or to a result.
  const mistake = Effect.fn(function* (choice: Choice, reason: string) {
    const reachedNames = reached(choice);
    if (
      !sampled.some((name) => reachedNames.has(name)) ||
      !dependsOnSample(reason)
    )
      return { reason };
    for (const [text, number] of otherSamples) {
      const sample: Choice = {};
      for (const name of sampled) {
        const type = definition(params[name]!).sql;
        if (/^(?:(?:LowCardinality|Nullable)\()*String\)*$/.test(type))
          sample[name] = text;
        else if (/^(?:Nullable\()?(?:U?Int|Float|Decimal)/.test(type))
          sample[name] = number;
      }
      if (!Object.keys(sample).length) break;
      const { rows, error } = yield* attempt({ ...sample, ...choice });
      if (rows) return { reason: undefined, rows };
      const other = error.reason!;
      if (!dependsOnSample(other)) return { reason: other };
    }
    // Clickbox has always described the usual choice, and needs samples that
    // work for it. The others must not add an error that a sample can cause.
    return { reason: choice === usual ? reason : undefined };
  });
  for (const result of results) {
    if (!result.error) continue;
    if (limits.has(result.error.reason!)) {
      if (result.choice === usual) return yield* result.error;
      continue;
    }
    const { reason, rows } = yield* mistake(
      result.choice,
      result.error.reason!,
    );
    if (reason)
      return yield* new InvalidQuery({
        cause: reason + " when " + describeChoice(result.choice, params),
        schema: true,
      });
    if (rows) retried.push({ choice: result.choice, rows });
  }
  const decoded = [];
  for (const { choice, rows } of [...results, ...retried])
    if (rows)
      decoded.push({
        choice,
        result: yield* Effect.result(decodeDescription(rows)),
      });
  const [described] = decoded;
  if (!described) return yield* first!.error!;
  const failed = decoded.find(({ result }) => result._tag === "Failure");
  if (failed?.result._tag === "Failure") {
    const { message } = failed.result.failure;
    return yield* decoded.every(
      ({ result }) =>
        result._tag === "Failure" && result.failure.message === message,
    )
      ? failed.result.failure
      : new InvalidQuery({
          cause: message + " when " + describeChoice(failed.choice, params),
        });
  }
  const fields = yield* Effect.fromResult(described.result);
  const shape = JSON.stringify(fields);
  return {
    fields,
    varies: decoded.some(
      ({ result }) =>
        result._tag === "Success" && JSON.stringify(result.success) !== shape,
    ),
  };
});
// Reading less data could avoid these.
const limits = new Set([
  "MEMORY_LIMIT_EXCEEDED",
  "TIMEOUT_EXCEEDED",
  "TOO_MANY_BYTES",
  "TOO_MANY_ROWS",
]);
// ClickHouse also uses these when it can't read text as the type it needs, or
// when text or a number is part of the name of a type or an argument.
const sampleReasons = new Set([
  "ILLEGAL_COLUMN",
  "ILLEGAL_TYPE_OF_ARGUMENT",
  "NO_COMMON_TYPE",
  "NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
  "SYNTAX_ERROR",
  "TYPE_MISMATCH",
  "UNKNOWN_AGGREGATE_FUNCTION",
  "UNKNOWN_TYPE",
]);
const dependsOnSample = (reason: string) =>
  !isSchemaReason(reason) || sampleReasons.has(reason);
// The check itself could not run.
const unavailable = new Set([
  "ABORTED",
  "ACCESS_DENIED",
  "ALL_CONNECTION_TRIES_FAILED",
  "AUTHENTICATION_FAILED",
  "CANNOT_SCHEDULE_TASK",
  "KEEPER_EXCEPTION",
  "NETWORK_ERROR",
  "NOT_ENOUGH_SPACE",
  "QUERY_WAS_CANCELLED",
  "QUOTA_EXCEEDED",
  "READONLY",
  "REQUIRED_PASSWORD",
  "SERVER_OVERLOADED",
  "SOCKET_TIMEOUT",
  "TOO_MANY_SIMULTANEOUS_QUERIES",
  "UNKNOWN_SETTING",
]);
const otherSamples = [
  ["0", "1"],
  ["64", "8"],
  ["2000-01-01", "2"],
  ["UTC", "3"],
  ["String", "16"],
  ["UInt8", "64"],
  ["day", "2026"],
  ["00000000-0000-0000-0000-000000000000", "5"],
  ["127.0.0.1", "7"],
] as const;
