import { createHash } from "node:crypto";
import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";
import {
  backfillTable,
  checkVisible,
  consistent,
  type jobJournal,
  JournalName,
  JournalReplicas,
  MigrationJournal,
} from "./journal.ts";
import { jobKind, rebuildOf } from "./model.ts";
import {
  Event,
  isZone,
  newAttempts,
  newEvents,
  rejectedGrant,
  withoutRejections,
} from "./plan.ts";

// Only the caller that still owns dispatch can prove it never sent the SQL.
// If either reconciliation request fails, leave the attempt unresolved.
export const startAttempt = Effect.fn("Attempt.start")(function* (
  journal: ReturnType<typeof jobJournal>,
  event: Omit<Event, "phase">,
) {
  yield* journal.append({ ...event, phase: "started" }).pipe(
    Effect.tapError(() =>
      Effect.gen(function* () {
        // Not every server confirmed the row, so nothing may add to it.
        if (yield* JournalReplicas) return;
        // The time zone of the insert has the same attempt.
        const rows = (yield* journal.read).filter(
          (e) => e.attempt === event.attempt && !isZone(e),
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

// Sends the insert of a batch whose start is recorded, and records how it ended.
// Returns the missing grant if ClickHouse refused it. After any other error, also
// one while recording, the outcome is unknown. Then nothing may send it again.
export const sendBatch = Effect.fn("Attempt.sendBatch")(function* <
  E extends Failed,
  R,
>(
  insert: {
    readonly sql: string;
    readonly attempt: string;
    readonly target: string;
    readonly params?: Record<string, string>;
    readonly settings?: Record<string, string> | undefined;
  },
  record: (phase: "failed" | "succeeded") => Effect.Effect<unknown, E, R>,
  unknown: (stopped: string) => ReturnType<typeof fault>,
) {
  const own = yield* Database;
  const db = insert.settings ? own.withSettings!(insert.settings) : own;
  return yield* db.command(insert.sql, insert.attempt, insert.params).pipe(
    Effect.as(undefined),
    // Only a recognised rejection proves that the batch wrote nothing.
    Effect.catch((error) => {
      const grant = rejectedGrant(error, insert.target, true);
      return grant === undefined ? Effect.fail(error) : Effect.succeed(grant);
    }),
    Effect.tap((grant) => record(grant ? "failed" : "succeeded")),
    Effect.mapError((error) => unknown(stoppedBy(error))),
  );
});

// Stop a batch whose start is recorded and whose insert was never sent. Only the
// process that made the attempt can know that.
const unsent = Effect.fn("Attempt.unsent")(function* (
  journal: ReturnType<typeof jobJournal>,
  event: Omit<Event, "phase">,
  reason: string,
  advice: string,
) {
  const recorded = yield* Effect.isSuccess(
    journal.append({ ...event, phase: "failed" }),
  );
  return yield* fault(
    event.path,
    reason +
      " This batch was not sent. " +
      (recorded
        ? advice
        : `Clickbox could not record that, so attempt ${event.attempt} stays uncertain and the job stays blocked.`),
  );
});

const sameJob = Schema.decodeUnknownEffect(Schema.Array(Event));
// Call this after the start of every batch is recorded and before its insert is
// sent. Another run may have written the batch, or have finished or closed the
// job, after which the name of the destination can belong to another table. The
// argument is in docs/contributing/migration-design.md.
export const checkOtherRuns = Effect.fn("Attempt.checkOtherRuns")(function* (
  id: string,
  job: string,
  journal: ReturnType<typeof jobJournal>,
  event: Omit<Event, "phase">,
) {
  const db = yield* Database;
  const rebuild = rebuildOf(job) !== undefined;
  const table = backfillTable(yield* JournalName);
  // Only the rows that matter, by the sorting key: this runs for every batch.
  const read = db
    .rows(
      "SELECT path, digest, attempt, phase FROM " +
        table +
        " WHERE project={id:UUID} AND database_name=currentDatabase() AND path IN ({batch:String},{verified:String},{closed:String})" +
        consistent,
      {
        id,
        batch: event.path,
        verified: job + "/verified",
        closed: job + "/closed",
      },
    )
    .pipe(Effect.flatMap(sameJob));
  // A row policy that hides only `closed` hid nothing before that row was there.
  // Then restart can have replaced the table. The policy can also come or go
  // next to the read, so look on both sides of it.
  const visible = rebuild ? checkVisible(table) : Effect.void;
  const found = yield* visible.pipe(
    Effect.andThen(read),
    Effect.tap(() => visible),
    Effect.result,
  );
  if (
    found._tag === "Failure" ||
    // An answer without this attempt is too old to show the others.
    !found.success.some((e) => e.attempt === event.attempt)
  )
    return yield* unsent(
      journal,
      event,
      `Cannot read the history of this ${jobKind(job)} again.`,
      `Run the ${jobKind(job)} again.`,
    );
  if (withoutRejections(found.success).some((e) => e.attempt !== event.attempt))
    return yield* unsent(
      journal,
      event,
      rebuild
        ? "Another run is or was working on this copy, or clickbox rebuild restart has closed it."
        : "Another run is or was working on this backfill.",
      `Make sure that no other run is active, then check clickbox ${rebuild ? "rebuild status <table>" : "backfill status " + job}.`,
    );
});

// A swap can start after a backfill has read the migrations and before it records
// its first batch, and would not see the job. So the job looks again, after that
// first start and before its insert. Later batches need only checkOtherRuns.
export const checkMigrations = Effect.fn("Attempt.checkMigrations")(function* (
  id: string,
  known: readonly Event[],
  journal: ReturnType<typeof jobJournal>,
  event: Omit<Event, "phase">,
) {
  const migrations = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const history = yield* Effect.result(migrations.read);
  if (history._tag === "Failure")
    return yield* unsent(
      journal,
      event,
      "Cannot read the migration journal again.",
      `Check migrate status, then run the ${jobKind(event.path)} again.`,
    );
  if (newAttempts(history.success, new Set(known.map((e) => e.attempt))))
    return yield* unsent(
      journal,
      event,
      `A migration has run or started since this ${jobKind(event.path)} began.`,
      `Check migrate status, then run the ${jobKind(event.path)} again.`,
    );
});

// Looks again just before a job is recorded as verified. A migration can drop a
// column and add it back, or let another view write to the destination, and the
// tables look the same afterwards. So any migration stops the job, whatever it
// is about. The next command knows it, and repeats only the checks.
export const checkMigrationsAfterRun = Effect.fn(
  "Attempt.checkMigrationsAfterRun",
)(function* (id: string, job: string, known: readonly Event[]) {
  const migrations = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const history = yield* Effect.result(migrations.read);
  const attempts = new Set(known.map((e) => e.attempt));
  const unverified =
    "Every batch is written, but this run did not record the job as verified.";
  // A changed schema needs reverify, also after a run.
  const again =
    'check backfill status, then reverify if it says "needs verification" and resume if not';
  if (
    history._tag === "Failure" ||
    // A journal that is gone reads as an empty one.
    !attempts.isSubsetOf(new Set(history.success.map((e) => e.attempt)))
  )
    return yield* fault(
      job,
      `Cannot read the migration journal again. ${unverified} Check migrate status, then ${again}. That repeats only the checks and inserts nothing again.`,
    );
  const paths = new Set(
    newEvents(history.success, attempts).map((e) => e.path),
  );
  if (paths.size)
    return yield* fault(
      job,
      `A migration ran in the meantime: ${[...paths].join(", ")}. ${unverified} If it did not change the tables or the view of this job, ${again}. That repeats only the checks and inserts nothing again. If it did, Clickbox can't tell whether earlier batches still fit. Compare it with the columns and the view that the job uses. If it changed their values, start over with a new destination table and a new job.`,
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

// The ID of an insert, with a part that shows in the query log which statement
// had it. Anybody can use an ID again.
const sqlHash = (sql: string) =>
  createHash("sha256").update(sql).digest("hex").slice(0, 16);
export const insertAttempt = (sql: string) =>
  crypto.randomUUID() + ":" + sqlHash(sql);
// An insert that writes only while its table has the recorded UUID. Version
// 0.9.0 and older sent the copy of a rebuild without that condition and this mark.
const bound = ":bound";
export const boundAttempt = (sql: string) => insertAttempt(sql) + bound;
export const isBound = (event: Event) => event.attempt.endsWith(bound);

// The query log can leave out the settings (log_query_settings) or the counters
// (log_profile_events), so a missing value proves nothing. An insert was written
// if it was not queued, or if it waited. Clickbox always sends async_insert.
const loggedWrite =
  "(notEmpty(ProfileEvents) AND ProfileEvents['AsyncInsertQuery']=0 OR Settings['async_insert']!='' AND Settings['wait_for_async_insert']!='0')";
const loggedSql = "startsWith(lower(hex(SHA256(query))),{hash:String})";
// A local log can prove a positive result. Absence, access errors, partial
// execution, duplicate terminal records and replica lag prove nothing. Neither
// does an insert that was queued without waiting, as older versions could send.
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
      `SELECT type, toUInt8(current_database=currentDatabase() AND query_kind='Insert' AND has(tables,concat(currentDatabase(),'.',{target:String})) AND ${loggedWrite} AND ${loggedSql}) AS matches
    FROM system.query_log WHERE query_id={attempt:String} AND is_initial_query AND type != 'QueryStart' LIMIT 2`,
      // The attempts of ordinary backfills and seeds have no hash.
      { attempt, target, hash: attempt.split(":")[1] ?? "" },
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

// Proves that an INSERT has ended with an error. It can have written some rows.
export const insertFailed = Effect.fn("Attempt.insertFailed")(function* (
  attempt: string,
) {
  const db = yield* Database;
  if (yield* running(attempt)) return false;
  const rows = yield* db
    .rows(
      `SELECT type, toUInt8(current_database=currentDatabase() AND ${loggedSql}) AS matches
    FROM system.query_log WHERE query_id={attempt:String} AND is_initial_query AND type != 'QueryStart' LIMIT 2`,
      { attempt, hash: attempt.split(":")[1] ?? "none" },
    )
    .pipe(Effect.catch(() => Effect.succeed([])));
  return loggedException(rows);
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
// included, may or may not come from this attempt and proves nothing. For CREATE
// OR REPLACE, give the UUID from before it, which only a replacement changes.
export const createAbsent = Effect.fn("Attempt.createAbsent")(function* (
  attempt: string,
  target: string,
  replaced?: string,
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
        (SELECT toUInt32(groupArray(toString(uuid))!=arrayFilter(id -> id!='',[{replaced:String}])) FROM system.tables WHERE database=currentDatabase() AND name={target:String}) AS present`,
        { attempt, target, replaced: replaced ?? "" },
      ),
    );
  }).pipe(Effect.catch(() => Effect.succeed(false)));
});

const swap = Schema.is(
  Schema.Tuple([
    Schema.Struct({
      // Only here does one server hold the whole outcome.
      engine: Schema.Literal("Atomic"),
      active: Schema.Literal(0),
      a: Schema.String,
      b: Schema.String,
    }),
  ]),
);
// Proves that an EXCHANGE TABLES which ended in a server exception swapped
// nothing. The caller supplies the exception. Give the UUIDs from before it.
export const exchangeAbsent = Effect.fn("Attempt.exchangeAbsent")(function* (
  attempt: string,
  step: { readonly target: string; readonly to: string },
  before: readonly [string, string],
) {
  const db = yield* Database;
  return yield* db
    .rows(
      `SELECT
        (SELECT engine FROM system.databases WHERE name=currentDatabase()) AS engine,
        (SELECT toUInt32(count()) FROM system.processes WHERE query_id={attempt:String}) AS active,
        (SELECT toString(any(uuid)) FROM system.tables WHERE database=currentDatabase() AND name={target:String}) AS a,
        (SELECT toString(any(uuid)) FROM system.tables WHERE database=currentDatabase() AND name={to:String}) AS b`,
      { attempt, target: step.target, to: step.to },
    )
    .pipe(
      Effect.map(
        (rows) =>
          swap(rows) && rows[0].a === before[0] && rows[0].b === before[1],
      ),
      Effect.catch(() => Effect.succeed(false)),
    );
});

const loggedException = Schema.is(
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
export const createLogged = (attempt: string, sql: string) =>
  rejection(attempt, sql, "query_kind='Create'");
export const createRejected = Effect.fn("Attempt.createRejected")(function* (
  attempt: string,
  target: string,
  sql: string,
  replaced?: string,
) {
  return (
    (yield* createLogged(attempt, sql)) &&
    (yield* createAbsent(attempt, target, replaced))
  );
});
export const exchangeRejected = Effect.fn("Attempt.exchangeRejected")(
  function* (
    attempt: string,
    step: {
      readonly target: string;
      readonly to: string;
      readonly sql: string;
    },
    before: readonly [string, string],
  ) {
    return (
      (yield* rejection(attempt, step.sql)) &&
      (yield* exchangeAbsent(attempt, step, before))
    );
  },
);
const records = Effect.fn("Attempt.records")(function* (
  attempt: string,
  sql: string,
  kind = "1",
) {
  const db = yield* Database;
  return yield* db
    .rows(
      `SELECT type, toUInt8(current_database=currentDatabase() AND ${kind} AND replaceRegexpAll(query,'^\\\\s+|[\\\\s;]+$','')={sql:String}) AS matches
    FROM system.query_log WHERE query_id={attempt:String} AND is_initial_query AND type != 'QueryStart' LIMIT 2`,
      { attempt, sql: sql.replace(/^\s+|[\s;]+$/g, "") },
    )
    .pipe(Effect.catch(() => Effect.succeed([])));
});
const rejection = (attempt: string, sql: string, kind?: string) =>
  Effect.map(records(attempt, sql, kind), loggedException);
const logged = Schema.is(
  Schema.Tuple([
    Schema.Struct({ type: Schema.String, matches: Schema.Number }),
  ]),
);
/** How this exact statement ended, if the query log has it. */
export const terminal = (attempt: string, sql: string, kind?: string) =>
  Effect.map(records(attempt, sql, kind), (rows: unknown) =>
    logged(rows) && rows[0].matches === 1
      ? rows[0].type === "QueryFinish"
        ? ("finished" as const)
        : ("failed" as const)
      : undefined,
  );

// Also for a view. A row policy can hide either from system.tables, but not from
// this. ClickHouse refuses it without SHOW TABLES.
export const tableExists = Effect.fn("Attempt.tableExists")(function* (
  name: string,
) {
  const db = yield* Database;
  const [{ result }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ result: Schema.Literals([0, 1]) })]),
  )(yield* db.rows("EXISTS TABLE " + name));
  return result === 1;
});
