import { lookups } from "@clickbox/core/functions";
import { parseSql, SqlSyntaxError } from "@clickbox/core/parser";
import { AnalysisEngine, DatabaseError } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  countChoices,
  describeChoice,
  findChoices,
  listChoices,
  maxChoices,
  usualChoice,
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
const decodeExists = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ result: Schema.Number })),
);
const decodeColumns = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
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

const inspectParsed = Effect.fn("Analyzer.inspect")(function* (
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
  // DESCRIBE finds any other mistake, but dictHas needs no attribute, so it does
  // not look for the dictionary. inspectQuery refuses what is not a plain name.
  const names = lookups(tree).flatMap((use) =>
    typeof use === "string" || use.attributes.length ? [] : [use.dictionary],
  );
  for (const name of new Set(names)) {
    const [found] = yield* decodeExists(
      yield* db.rows("EXISTS DICTIONARY `" + name + "`", {}),
    );
    if (!found?.result)
      return yield* new InvalidQuery({
        cause: `No dictionary ${name} exists in this database.`,
        schema: true,
      });
  }
  return statement;
});

// The columns that a view writes. No application reads them, so they can have
// types without a TypeScript type, such as aggregate states.
export const describeView = Effect.fn("Analyzer.describeView")(function* (
  select: string,
) {
  const db = yield* AnalysisEngine;
  const statement = yield* inspectParsed(select, yield* parseSql(select));
  if (statement.kind !== "query" || Object.keys(statement.params).length)
    return yield* new InvalidQuery({
      cause: "Expected a SELECT without parameters",
    });
  const { query, query_params } = descriptionRequest(statement.text, {});
  return yield* decodeColumns(yield* db.rows(query, query_params));
});

const analyzeParsed = (sql: string, tree: unknown) =>
  describeParsed(sql, tree).pipe(
    Effect.mapError((error) => {
      if (!(error instanceof DatabaseError)) return error;
      const identifier = plainName(error);
      return identifier === undefined
        ? error
        : new DatabaseError({ ...error, cause: error.cause, identifier });
    }),
  );
const describeParsed = Effect.fn("Analyzer.analyze")(function* (
  sql: string,
  tree: unknown,
) {
  const db = yield* AnalysisEngine;
  const statement = yield* inspectParsed(sql, tree);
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
    findChoices(tree, params, samples),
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
  {
    values,
    reached,
    shapes,
    types,
    fieldParameters,
  }: ReturnType<typeof findChoices>,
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
  const { choice: expected, unread } = usualChoice(values, params, samples);
  // The choices below replace these samples, so report a wrong one first. If
  // it works, that was the usual choice, and the others are all extra.
  if (unread) yield* describe({});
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

  // A sample stands in for the real value of every other parameter, so it can
  // fail in a branch that is correct. '' is not a number, a type or a time zone.
  const sampled = Object.keys(params).filter(
    (name) => !values.has(name) && !Object.hasOwn(samples, name),
  );
  const usual = unread
    ? undefined
    : results.find(({ choice }) =>
        Object.entries(choice).every(
          ([name, value]) => value === expected[name],
        ),
      )?.choice;
  // The same mistake for every value is not about the values, unless another
  // sample gets past it for some of them.
  const same =
    first?.error &&
    results.every(
      ({ error }) =>
        error !== undefined &&
        error.reason === first.error.reason &&
        plainName(error) === plainName(first.error),
    )
      ? first.error
      : undefined;
  const shaped = sampled.some((name) => shapes.has(name));
  const isDefinite = ({ reason, cause }: DatabaseError) => {
    if (reason !== "UNKNOWN_IDENTIFIER" || !shaped)
      return definite.has(reason!);
    const unknown = unknownName(cause);
    if (!unknown) return false;
    const deciding = fieldParameters(unknown.name);
    return !sampled.some((parameter) => deciding.has(parameter));
  };
  const retried: { choice: Choice; rows: unknown[] }[] = [];
  // Find a mistake that the samples can't have caused. Other samples can get
  // past the first error, to another one or to a result.
  const mistake = Effect.fn(function* (choice: Choice, failure: DatabaseError) {
    const reason = failure.reason!;
    // Leave the other samples alone. They fail for every choice.
    const reachedNames = reached(choice);
    const replaced = sampled.filter(
      (name) =>
        reachedNames.has(name) ||
        (reason === "UNKNOWN_IDENTIFIER" && shapes.has(name)),
    );
    const unrelated = !replaced.length;
    if (isDefinite(failure) || (unrelated && (same || choice === usual)))
      return { reason, error: failure };
    const names = unrelated ? sampled : replaced;
    let complete = true;
    for (const attempted of otherSamples.keys()) {
      const sample: Choice = {};
      for (const [i, name] of names.entries()) {
        const value = otherSample(params[name]!, attempted, i, names.length);
        if (value === undefined) complete = false;
        else sample[name] = value;
      }
      if (!Object.keys(sample).length) break;
      const { rows, error } = yield* attempt({ ...sample, ...choice });
      if (rows) return { reason: undefined, rows };
      if (isDefinite(error)) return { reason: error.reason!, error };
    }
    // Clickbox has always described the usual choice, and needs samples that
    // work for it. The others must not add an error that a sample can cause.
    return {
      reason: (unrelated && complete) || choice === usual ? reason : undefined,
      error: failure,
    };
  });
  if (same && (isDefinite(same) || limits.has(same.reason!)))
    return yield* same;
  const mistakes: { choice: Choice; reason: string; error: DatabaseError }[] =
    [];
  for (const result of results) {
    if (!result.error) continue;
    if (limits.has(result.error.reason!)) {
      if (result.choice === usual) return yield* result.error;
      continue;
    }
    const { reason, rows, error } = yield* mistake(result.choice, result.error);
    if (reason) mistakes.push({ choice: result.choice, reason, error });
    if (rows) retried.push({ choice: result.choice, rows });
    // Without `same`, one mistake is enough.
    if (reason && (!same || reason !== same.reason)) break;
  }
  if (
    same &&
    !retried.length &&
    mistakes.every(({ reason }) => reason === same.reason)
  )
    return yield* same;
  const found =
    mistakes.find(({ reason }) => reason !== same?.reason) ?? mistakes[0];
  if (found) {
    const name = plainName(found.error);
    return yield* new InvalidQuery({
      cause:
        found.reason +
        (name === undefined ? "" : " " + name) +
        " when " +
        describeChoice(found.choice, params),
      schema: true,
    });
  }
  const decoded = [];
  const typed = sampled.some((name) => types.has(name));
  let unsupported = false;
  for (const { choice, rows } of [...results, ...retried]) {
    if (!rows) continue;
    const result = yield* Effect.result(decodeDescription(rows));
    // A sample can name a type that has no fields or that Clickbox can't read.
    if (result._tag === "Failure" && typed && choice !== usual)
      unsupported = true;
    else decoded.push({ choice, result });
  }
  const [described] = decoded;
  if (!described) {
    const rows = results.find((result) => result.rows)?.rows;
    if (!rows) return yield* first!.error!;
    return { fields: yield* decodeDescription(rows), varies: true };
  }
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
    varies:
      unsupported ||
      decoded.some(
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
// A sample can't cause these. It can cause the others: ClickHouse may not be
// able to read it as the type it needs, or it may be the name of a type.
const definite = new Set([
  "ALIAS_REQUIRED",
  "AMBIGUOUS_COLUMN_NAME",
  "AMBIGUOUS_IDENTIFIER",
  "ILLEGAL_AGGREGATION",
  "MULTIPLE_EXPRESSIONS_FOR_ALIAS",
  "NOT_AN_AGGREGATE",
  "NO_SUCH_COLUMN_IN_TABLE",
  "TOO_FEW_ARGUMENTS_FOR_FUNCTION",
  "TOO_MANY_ARGUMENTS_FOR_FUNCTION",
  "UNKNOWN_DATABASE",
  "UNKNOWN_FUNCTION",
  "UNKNOWN_IDENTIFIER",
  "UNKNOWN_TABLE",
]);
// The HTTP client leaves out the start of the message. A quoted name can have
// spaces in it.
function unknownName(cause: unknown) {
  if (!(cause instanceof Error)) return;
  const message = cause.message.replace(/^Code: \d+\. DB::Exception: /, "");
  const names =
    /^(?:Unknown expression (?:or function )?identifier|Identifier) (?:`((?:\\.|``|[^`\\])+)`|'(.+?)' cannot be |(.+?) nested path )/s.exec(
      message,
    );
  if (!names) return;
  const [, escaped, quoted, compound] = names;
  if (escaped !== undefined)
    return { name: escaped.replace(/\\(.)|`(?=`)/gs, "$1"), certain: true };
  // The other two are not escaped. A name with these words in it could end at
  // any of them. The message also repeats the query, so this can be too strict.
  const end = quoted === undefined ? " nested path " : "' cannot be ";
  return {
    name: (quoted ?? compound)!,
    certain: message.split(end).length === 2,
  };
}
// The unknown name, if a message can show it without quotes.
function plainName({ reason, cause }: DatabaseError) {
  const unknown =
    reason === "UNKNOWN_IDENTIFIER" ? unknownName(cause) : undefined;
  return unknown?.certain && /^[a-z_]\w*(?:\.[a-z_]\w*)*$/i.test(unknown.name)
    ? unknown.name
    : undefined;
}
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
// Give each parameter a value of its own, in both orders, because two equal
// ones can also fail, as in 1 / (a - b). `undefined` for the types that
// have no other sample here.
function otherSample(
  type: string,
  attempt: number,
  index: number,
  count: number,
) {
  const [text, number] = otherSamples[attempt]!;
  const step = attempt % 2 ? count - 1 - index : index;
  let parsed = definition(type);
  while (parsed.kind === "Nullable" || parsed.kind === "LowCardinality")
    parsed = parsed.children[0]!;
  if (parsed.kind === "Enum")
    return parsed.names[(attempt + 1) % parsed.names.length];
  if (parsed.kind === "Bool") return attempt % 2 ? "0" : "1";
  const [, array, element] = /^(Array\()?(\w+)/.exec(parsed.sql) ?? [];
  const wrap = (value: string, quote = "'") =>
    array ? "[" + quote + value + quote + "]" : value;
  const two = (value: number) => String(value).padStart(2, "0");
  // Years and months apart at first, and then days, for a query that lists
  // everything between two dates.
  const far = attempt < 4 ? attempt + step : 0;
  const day = [
    2000 + (far % 32),
    two(1 + (far % 12)),
    two(1 + ((3 * attempt + step) % 28)),
  ].join("-");
  if (element === "String") return wrap(text);
  if (/^(?:U?Int|Float|Decimal)/.test(element!))
    return wrap(String(Number(number) + (step % 32)), "");
  if (/^Date(?:32)?$/.test(element!)) return wrap(day);
  if (/^DateTime(?:64)?$/.test(element!))
    return wrap(`${day} ${two(attempt)}:${two(7 * attempt)}:${two(attempt)}`);
  if (element === "UUID")
    return wrap(
      "00000000-0000-0000-0000-" + String(step + 1).padStart(12, "0"),
    );
  return undefined;
}
