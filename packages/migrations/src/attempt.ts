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
