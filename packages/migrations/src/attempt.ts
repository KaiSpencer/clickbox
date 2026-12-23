import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";
import type { jobJournal } from "./journal.ts";
import type { Event } from "./plan.ts";

// Only the caller that still owns dispatch can prove it never sent the SQL.
// If either reconciliation request fails, leave the attempt unresolved.
export const startAttempt = Effect.fn("Attempt.start")(function* (
  journal: ReturnType<typeof jobJournal>,
  event: Omit<Event, "phase">,
) {
  yield* journal.append({ ...event, phase: "started" }).pipe(
    Effect.tapError(() =>
      Effect.gen(function* () {
        const rows = (yield* journal.read).filter(
          (e) => e.attempt === event.attempt,
        );
        if (
          rows.length === 1 &&
          rows[0]?.phase === "started" &&
          rows[0].path === event.path &&
          rows[0].digest === event.digest
        )
          yield* journal.append({ ...event, phase: "failed" });
      }).pipe(Effect.ignore),
    ),
  );
});

type Failed = { readonly reason?: string; readonly cause?: unknown };

// ClickHouse names the setting in only some of its messages.
const limits = [
  [/Limit for rows to GROUP BY/, "max_rows_to_group_by"],
  [/to read exceeded, max rows/, "max_rows_to_read"],
  [/to read exceeded, max bytes/, "max_bytes_to_read"],
  [/^Timeout exceeded: elapsed/, "max_execution_time"],
  [/^Query memory limit exceeded/, "max_memory_usage"],
  [/^User memory limit exceeded/, "max_memory_usage_for_user"],
] as const;
// The limit that stopped a statement, and its setting if that is known.
export function limitOf({ reason = "", cause }: Failed) {
  if (!/^(TOO_MANY_|TOO_SLOW|MEMORY_LIMIT_|TIMEOUT_|QUOTA_)/.test(reason))
    return undefined;
  const text = cause instanceof Error ? cause.message : "";
  const setting =
    /controlled by '(\w+)' setting/.exec(text)?.[1] ??
    limits.find(([message]) => message.test(text))?.[1];
  return { reason, setting };
}

// Which limit stopped a statement, for the end of a message. ClickHouse can
// have written some rows before that, so the outcome of a write stays unknown.
export function stoppedBy(error: Failed) {
  const limit = limitOf(error);
  if (!limit) return "";
  return ` ClickHouse stopped it with ${limit.reason}${limit.setting ? `, because of the setting ${limit.setting}` : ""}.`;
}

export const running = Effect.fn("Attempt.running")(function* (
  attempt: string,
) {
  const db = yield* Database;
  return (
    (yield* db
      .rows(
        "SELECT 1 FROM system.processes WHERE query_id={attempt:String} AND is_initial_query AND current_database=currentDatabase() AND query_kind='Insert'",
        { attempt },
      )
      .pipe(Effect.catch(() => Effect.succeed([])))).length > 0
  );
});

// A local log can prove a positive result. Absence, access errors, partial
// execution, duplicate terminal records and replica lag prove nothing.
export const insertOutcome = Effect.fn("Attempt.insertOutcome")(function* (
  attempt: string,
  target: string,
) {
  const db = yield* Database;
  const uncertain = fault(
    attempt,
    "Cannot prove INSERT outcome. Check system.query_log on the executing replica after logs flush. No history was recorded.",
  );
  if (yield* running(attempt))
    return yield* fault(attempt, "INSERT is still running.");
  const rows = yield* db
    .rows(
      `SELECT type, toUInt8(current_database=currentDatabase() AND query_kind='Insert' AND has(tables,concat(currentDatabase(),'.',{target:String}))) AS matches
    FROM system.query_log WHERE query_id={attempt:String} AND is_initial_query AND type != 'QueryStart' LIMIT 2`,
      { attempt, target },
    )
    .pipe(Effect.mapError(() => uncertain));
  if (
    !Schema.is(
      Schema.Tuple([
        Schema.Struct({
          type: Schema.Literal("QueryFinish"),
          matches: Schema.Literal(1),
        }),
      ]),
    )(rows)
  )
    return yield* uncertain;
});

// ClickHouse answered with an exception, so the request reached a verdict.
// Transport errors and gateway responses carry no numeric server code.
export const serverException = (error: {
  readonly reason?: string;
  readonly cause: unknown;
}) =>
  error.reason !== undefined &&
  error.cause instanceof Error &&
  "code" in error.cause &&
  /^\d+$/.test(String(error.cause.code));

// ClickHouse checks every setting before it changes the table, so an unknown
// or read-only one proves that nothing ran. The error of another replica has the
// same code but another message, and this one may have changed.
export const settingRefused = (
  kinds: readonly string[],
  error: Parameters<typeof serverException>[0],
) =>
  kinds.includes("modifySetting") &&
  error.cause instanceof Error &&
  "code" in error.cause &&
  ["115", "472"].includes(String(error.cause.code)) &&
  /^(Unknown setting|Setting) '/.test(error.cause.message);

const absence = Schema.is(
  Schema.Tuple([
    Schema.Struct({
      // Other database engines apply DDL on several replicas. One replica
      // cannot prove what the rest hold or still run.
      engine: Schema.Literals(["Atomic", "Ordinary"]),
      present: Schema.Literal(0),
      active: Schema.Literal(0),
    }),
  ]),
);
export const granted = Schema.is(
  Schema.Tuple([Schema.Struct({ result: Schema.Literal(1) })]),
);
// Proves that a CREATE which ended in a server exception left nothing behind.
// The caller supplies the exception. An existing object, IF NOT EXISTS
// included, may or may not come from this attempt and proves nothing.
export const createAbsent = Effect.fn("Attempt.createAbsent")(function* (
  attempt: string,
  target: string,
) {
  const db = yield* Database;
  return yield* Effect.gen(function* () {
    // Without this grant an existing table looks absent.
    if (!granted(yield* db.rows("CHECK GRANT SHOW TABLES ON " + target)))
      return false;
    return absence(
      yield* db.rows(
        `SELECT
        (SELECT engine FROM system.databases WHERE name=currentDatabase()) AS engine,
        (SELECT toUInt32(count()) FROM system.processes WHERE query_id={attempt:String}) AS active,
        (SELECT toUInt32(count()) FROM system.tables WHERE database=currentDatabase() AND name={target:String}) AS present`,
        { attempt, target },
      ),
    );
  }).pipe(Effect.catch(() => Effect.succeed(false)));
});

const createException = Schema.is(
  Schema.Tuple([
    Schema.Struct({
      type: Schema.Literals([
        "ExceptionBeforeStart",
        "ExceptionWhileProcessing",
      ]),
      matches: Schema.Literal(1),
    }),
  ]),
);
// The same proof after the response is gone. The query log holds the
// exception. A missing, inaccessible or conflicting record proves nothing.
// A query ID can be reused, so the record must also hold this exact statement.
// The log can shorten a statement or mask it. That proves nothing either.
export const createRejected = Effect.fn("Attempt.createRejected")(function* (
  attempt: string,
  target: string,
  sql: string,
) {
  const db = yield* Database;
  const rows = yield* db
    .rows(
      `SELECT type, toUInt8(current_database=currentDatabase() AND query_kind='Create' AND replaceRegexpAll(query,'^\\\\s+|[\\\\s;]+$','')={sql:String}) AS matches
    FROM system.query_log WHERE query_id={attempt:String} AND is_initial_query AND type != 'QueryStart' LIMIT 2`,
      { attempt, sql: sql.replace(/^\s+|[\s;]+$/g, "") },
    )
    .pipe(Effect.catch(() => Effect.succeed([])));
  return createException(rows) && (yield* createAbsent(attempt, target));
});
