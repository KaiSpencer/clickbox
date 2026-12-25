import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  checkMigrations,
  checkMigrationsAfterRun,
  checkOtherRuns,
  insertOutcome,
  sendBatch,
  startAttempt,
} from "../attempt.ts";
import {
  consistent,
  JournalName,
  backfillTable,
  jobJournal,
} from "../journal.ts";
import type { Event } from "../plan.ts";
import type { MigrationSteps } from "../source.ts";
import { drift } from "../schema.ts";
import { fault } from "../changes.ts";
import { everyRow } from "../cluster.ts";
import { estimate, verified, type Planned } from "./planner.ts";
import { params, type Checked } from "./ranges.ts";
import {
  checkFinal,
  checkFindsAll,
  columnZone,
  rowsOf,
  stateOf,
} from "./visible.ts";
import { checkViewAfterRun, compareDefinitions } from "./checked.ts";
import { parseFilter } from "./filter.ts";
import type { Servers } from "./servers.ts";
import { checkFirstReverify } from "./reverify.ts";
import { checkFilterColumns } from "./scaffold.ts";
import {
  checkPath,
  reduceBatches,
  writePath,
  zonePath,
  timing,
  type Detail,
} from "./progress.ts";

export type Options = {
  concurrency?: number;
  batch?: number;
  report?: (line: string) => void;
};
export const executeBatches = Effect.fn("Backfill.executeBatches")(function* (
  job: Planned,
  context: {
    id: string;
    digest: string;
    records: Event[];
    pauses: number;
    resumes: number;
    action: string;
    paused: boolean;
    limit?: number;
    options: Options;
    applied: MigrationSteps;
    migrationEvents: readonly Event[];
    root: string;
    checked: Checked | undefined;
    // In a project with replicated tables.
    servers: Servers | undefined;
  },
) {
  const {
    id,
    digest,
    records,
    pauses,
    resumes,
    action,
    paused,
    limit,
    options,
    applied,
    root,
    servers,
  } = context;
  const { name, spec, batches, full } = job;
  const journal = jobJournal(id);
  const db = yield* Database;
  const { zone: recorded, ...status } = reduceBatches(
    records,
    digest,
    batches,
    job.followsServer,
  );
  const total = batches.length;
  const ceiling = spec.concurrency ?? 1,
    concurrency = options.concurrency ?? ceiling;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > ceiling
  )
    return yield* fault(
      name,
      "Choose --concurrency between 1 and " + ceiling + ".",
    );
  const requested = pauses > resumes && status.state !== "verified";
  const uncertain = status.batches.filter((b) => b.phase === "uncertain");
  const summary = () => ({
    name,
    total,
    concurrency,
    source: spec.source,
    destination: spec.destination,
    strategy: spec.strategy,
    column: spec.range.column,
    partition: job.partition,
    estimates: undefined,
    elapsedMs: undefined,
    workMs: undefined,
    etaMs: undefined,
    ...status,
    ...(requested ? { pauseRequested: true } : {}),
  });
  const save = (
    path: string,
    phase: Event["phase"],
    attempt: string = crypto.randomUUID(),
    duration?: number,
  ) =>
    journal.append({
      path: name + "/" + path,
      phase,
      digest,
      attempt,
      ...(duration === undefined
        ? {}
        : { duration_ms: String(Math.round(duration)) }),
    });
  if (action === "pause") {
    if (status.state === "verified") return summary();
    if (!requested) {
      yield* journal.prepare;
      yield* journal.append({
        path: name + ".pause",
        digest,
        attempt: crypto.randomUUID(),
        phase: "pause",
      });
    }
    return { ...summary(), state: "pause requested", pauseRequested: true };
  }
  if (action === "resolve") {
    const batch =
      options.batch === undefined && uncertain.length === 1
        ? uncertain[0]
        : uncertain.find((b) => b.index === options.batch);
    if (!batch?.attempt || !status.resolvable)
      return yield* fault(
        name,
        "Select one uncertain batch with --batch N and unchanged job, tables and schema.",
      );
    const success = {
      path: writePath(batch.index),
      phase: "succeeded",
      attempt: batch.attempt,
      digest,
    } as const;
    const { zone: _, ...next } = reduceBatches(
      [...records, success],
      digest,
      batches,
      job.followsServer,
    );
    if (next.batches[batch.index]?.phase !== "acknowledged")
      return yield* fault(name, "Conflicting batch evidence.");
    yield* insertOutcome(batch.attempt, spec.destination);
    yield* save(success.path, success.phase, success.attempt);
    return { ...summary(), ...next, attempt: success.attempt };
  }
  if (
    concurrency > 1 &&
    ["plan", "run", "resume"].includes(action) &&
    status.state !== "verified"
  ) {
    const [row] = yield* db.rows(
      "SELECT empty(dependencies_table) AS safe FROM system.tables WHERE database=currentDatabase() AND name={dst:String}",
      { dst: spec.destination },
    );
    if (!Schema.is(Schema.Struct({ safe: Schema.Literals([1, true]) }))(row))
      return yield* fault(
        name,
        "Destination has downstream dependencies. Use --concurrency 1.",
      );
  }
  if (action === "plan" || action === "status") {
    const estimates = yield* estimate(job).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    // A missing process is never negative proof. Show only directly observed
    // work, preserving the blocked state for every other unresolved write.
    const observing = status.batches.filter(
      (b) => b.attempt && b.phase !== "verified",
    );
    if (observing.length && (status.resolvable || status.state === "paused")) {
      const active = yield* db
        .rows(
          "SELECT query_id FROM system.processes WHERE current_database=currentDatabase() AND is_initial_query AND query_kind IN ('Select','Insert')",
        )
        .pipe(Effect.catch(() => Effect.succeed([])));
      const ids = new Set(
        active.flatMap((r) =>
          Schema.is(Schema.Struct({ query_id: Schema.String }))(r)
            ? [r.query_id]
            : [],
        ),
      );
      for (const b of observing) {
        if (b.phase === "uncertain" && ids.has(b.attempt!))
          b.phase = "inserting";
        else if (b.phase !== "uncertain" && ids.has("verify-" + b.attempt))
          b.phase = "verifying";
      }
      if (
        uncertain.every((b) => b.phase === "inserting") &&
        observing.some(
          (b) => b.phase === "inserting" || b.phase === "verifying",
        )
      ) {
        status.state = "running";
        status.reason = undefined;
        status.resolvable = false;
      }
    }
    const { workMs, etaMs } = timing(
      status.batches,
      estimates?.batches,
      status.state === "running" && !requested,
    );
    const counts = Object.fromEntries(
      Array.from(
        Map.groupBy(status.batches, (b) => b.phase),
        ([phase, rows]) => [phase, rows.length],
      ),
    );
    return {
      ...summary(),
      counts,
      estimates: estimates ?? null,
      workMs,
      etaMs,
      ...(action === "plan"
        ? {
            sql: job.sql,
            verify: job.verify,
            spec,
            comparesDefinitions: !!context.checked,
            // A run reads these columns of the whole table.
            readsAll: job.columns.map((c) => `${spec.source}.${c}`).join(", "),
          }
        : {}),
    };
  }
  if (status.state === "blocked") return yield* fault(name, status.reason!);
  if ((status.state === "needs verification") !== (action === "reverify"))
    return yield* fault(
      name,
      status.state === "needs verification"
        ? `The schema changed. Check the change, then run clickbox backfill reverify ${name} --ingestion-paused.`
        : "Reverify only a job whose batches are all verified, after a schema change.",
    );
  if (status.state === "verified") return summary();
  if (requested && action !== "resume" && action !== "reverify")
    return yield* fault(
      name,
      "Pause requested. Use backfill resume to continue.",
    );
  if (!paused)
    return yield* fault(
      name,
      "Pause ingestion and confirm with --ingestion-paused.",
    );
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    return yield* fault(name, "Expected positive --batches.");
  const { changes, expected } = yield* drift(
    applied,
    root,
    [],
    context.migrationEvents,
  );
  if (changes.length)
    return yield* fault(name, "Schema drift. Run schema diff.");
  if (spec.filter !== undefined)
    yield* checkFilterColumns(
      name,
      yield* parseFilter(spec.filter),
      expected.find((t) => t.name === spec.source)!,
      applied,
      "The filter of this job no longer fits its source, so it could find other rows than the view.",
    );
  const nothingCopied = () =>
    status.batches.every(
      (b) => b.phase === "pending" || b.phase === "rejected",
    );
  const unwritten = nothingCopied();
  // Nothing has compared the whole range and the definitions yet.
  const first = !records.some((e) => /^(re)?verified/.test(e.path));
  const view =
    action === "reverify"
      ? first
        ? yield* checkFirstReverify(job, context.checked, expected, applied)
        : undefined
      : context.checked
        ? yield* compareDefinitions(
            name,
            spec,
            context.checked,
            expected,
            applied,
            unwritten ? "start" : "resume",
          )
        : undefined;
  // From here on, any server can answer.
  if (servers) {
    yield* journal.prepare;
    yield* servers.ready("This run has not sent anything, because ");
  }
  if (
    unwritten &&
    (yield* db.rows(
      "SELECT 1 FROM " + spec.destination + " LIMIT 1" + consistent,
    )).length
  )
    return yield* fault(
      name,
      "Use an empty isolated destination to avoid double counting.",
    );
  yield* journal.prepare;
  yield* checkFinal(
    name,
    rowsOf(job),
    action === "reverify" ? action : unwritten ? "start" : "resume",
  );
  const next = action === "reverify" ? action : "resume";
  // Days begin at another time if the time zone of the column changes. The check
  // would then compare other rows than the ones that were copied, and can pass
  // although a day at the edge of the job lost some.
  let zone = recorded;
  let zoneIsRecorded = recorded !== undefined;
  const sameZone = Effect.gen(function* () {
    if (!job.followsServer) return;
    const { source, range } = spec;
    const now = yield* columnZone(name, source, range.column);
    zone ??= now;
    if (now !== zone)
      return yield* fault(
        name,
        `${stateOf(spec.destination, nothingCopied() ? "start" : next)} The time zone of ${source}.${range.column} was ${zone} when this job started and is now ${now}, so days would begin at another time. If the server's time zone changed, set it back and ${next}. Otherwise create a new job with a new destination table.`,
      );
  });
  // A job whose filter is unclear must not copy more batches either.
  if (unwritten || job.unclear) {
    // Before the comparison, so that a change during it is noticed.
    yield* sameZone;
    yield* checkFindsAll(name, rowsOf(job), unwritten ? "start" : next);
  }
  if (action === "resume")
    for (let n = resumes; n < pauses; n++)
      yield* journal.append({
        path: name + ".resume",
        digest,
        attempt: crypto.randomUUID(),
        phase: "pause",
      });
  const table = backfillTable(yield* JournalName);
  const pauseRequested = Effect.gen(function* () {
    const [row] = yield* db.rows(
      "SELECT toUInt32(count()) AS n FROM " +
        table +
        " WHERE project={id:UUID} AND database_name=currentDatabase() AND path={key:String}" +
        consistent,
      { id, key: name + ".pause" },
    );
    if (!Schema.is(Schema.Struct({ n: Schema.Number }))(row))
      return yield* fault(name, "Cannot read pause requests.");
    return row.n > pauses;
  });
  let stopped = false;
  let checked = false;
  const started = performance.now();
  const processBatch = Effect.fn("Backfill.processBatch")(function* (
    b: Detail,
  ) {
    const sends = b.phase === "pending" || b.phase === "rejected";
    if (stopped) return;
    // Before the attempt, so that nothing is open if this stops.
    if (sends)
      yield* (
        servers?.wait(`Batch ${b.index} was not sent, because `) ?? Effect.void
      );
    if (stopped || (yield* pauseRequested)) {
      stopped = true;
      return;
    }
    if (stopped) return;
    const bindings = params(spec.range.type, b);
    const path = writePath(b.index);
    if (sends) {
      // Also since the comparison above, which must count the same days.
      yield* sameZone;
      const attempt = crypto.randomUUID();
      // The first insert that can count ties the job to its zone. If this fails,
      // nothing was sent. A rejected insert ends the run.
      if (zone !== undefined && !zoneIsRecorded)
        yield* save(zonePath(zone), "accepted", attempt);
      zoneIsRecorded = true;
      b.attempt = attempt;
      b.phase = "inserting";
      const start = performance.now();
      const event = { path: name + "/" + path, digest, attempt };
      yield* startAttempt(journal, event);
      yield* checkOtherRuns(id, name, journal, event);
      if (!checked)
        yield* checkMigrations(id, context.migrationEvents, journal, event);
      checked = true;
      const grant = yield* sendBatch(
        {
          sql: job.sql,
          attempt,
          target: spec.destination,
          params: bindings,
          settings: servers && everyRow,
        },
        (phase) => save(path, phase, attempt, performance.now() - start),
        (stopped) =>
          fault(
            name,
            "Unknown outcome for batch " +
              b.index +
              " (" +
              attempt +
              "). Automatic retry blocked." +
              stopped,
          ),
      );
      if (grant)
        return yield* fault(
          name,
          "Rejected batch " + b.index + ". Grant " + grant + " and resume.",
        );
    }
    // For an insert of an earlier run, the last row of this run is newer.
    if (servers)
      yield* servers.wait(
        `Batch ${b.index} is inserted but not checked yet, because `,
        sends ? { attempt: b.attempt!, phase: "succeeded" } : undefined,
      );
    // The insert is recorded, so its outcome stays known.
    yield* sameZone;
    b.phase = "verifying";
    const check = performance.now();
    const valid = verified(
      yield* db.rows(job.verify, bindings, undefined, "verify-" + b.attempt),
    );
    const attempt = crypto.randomUUID();
    yield* save(
      checkPath(b.index),
      valid ? "verified" : "failed",
      attempt,
      performance.now() - check,
    );
    if (valid) servers?.confirmed({ attempt, phase: "verified" });
    if (!valid)
      return yield* fault(
        name,
        "Verification failed for batch " +
          b.index +
          ". Fix the data and resume without reinserting.",
      );
    b.phase = "verified";
    status.completed++;
    options.report?.(
      "Batch " +
        b.index +
        " verified · " +
        status.completed +
        "/" +
        total +
        " · " +
        Math.round((performance.now() - started) / 1000) +
        "s elapsed",
    );
  });
  // Catch each failure inside its worker. Interrupting siblings could lose a
  // committed write's acknowledgement. Finish old checks before new inserts.
  for (const queue of [
    status.batches.filter(
      (b) => b.phase === "acknowledged" || b.phase === "verification failed",
    ),
    status.batches
      .filter((b) => b.phase === "pending" || b.phase === "rejected")
      .slice(0, limit),
  ]) {
    const results = yield* Effect.forEach(
      queue,
      (b) =>
        processBatch(b).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              stopped = true;
            }),
          ),
          Effect.result,
          Effect.uninterruptible,
        ),
      { concurrency },
    );
    for (const r of results)
      if (r._tag === "Failure") return yield* Effect.fail(r.failure);
    if (stopped) break;
  }
  const result = {
    ...summary(),
    pauseRequested: stopped || undefined,
    state: "paused",
    elapsedMs: Math.round(performance.now() - started),
  };
  if (stopped || status.completed < total) return result;
  if (yield* pauseRequested) return { ...result, pauseRequested: true };
  yield* (
    servers?.ready(
      "Every batch is inserted and checked, but the job is not verified yet, because ",
    ) ?? Effect.void
  );
  // An index can be built again during a pause, with the values of another time
  // zone. Compare before the final check: as long as the time zone stays, rows
  // that ClickHouse finds now are also found by that check.
  yield* sameZone;
  yield* checkFindsAll(name, rowsOf(job), next);
  if (!verified(yield* db.rows(job.verify, params(spec.range.type, full))))
    return yield* fault(
      name,
      `Full-range verification failed. ClickHouse may have skipped rows in single batches, although it finds them in the whole range. See https://clickbox.dev/docs/backfills#if-clickhouse-skips-rows. Otherwise fix the data and ${action === "reverify" ? "reverify" : "resume"} without reinserting.`,
    );
  if (view !== undefined)
    yield* checkViewAfterRun(name, view, spec.destination, expected, applied);
  yield* sameZone;
  yield* checkMigrationsAfterRun(id, name, context.migrationEvents);
  yield* save(
    action === "reverify" ? "reverified/" + digest : "verified",
    "verified",
  );
  return {
    ...result,
    state: "verified",
    elapsedMs: Math.round(performance.now() - started),
  };
});
