import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { stoppedBy } from "../attempt.ts";
import { fault } from "../changes.ts";
import { consistent } from "../journal.ts";
import type { Planned } from "./planner.ts";
import { dayOf, daysOf, params, predicate } from "./ranges.ts";

export const alreadyCopied = (destination: string) =>
  `${destination} already has rows of this job, but they are not verified.`;

// The time zone that a DateTime without one uses. It is the one of the session
// that created the table, and the server's once the table is loaded again.
export const columnZone = Effect.fn("Backfill.columnZone")(function* (
  name: string,
  source: string,
  column: string,
) {
  const db = yield* Database;
  const [row] = yield* db.rows(
    `SELECT timeZoneOf(any(${column})) AS zone FROM ${source} WHERE 0`,
  );
  if (!Schema.is(Schema.Struct({ zone: Schema.NonEmptyString }))(row))
    return yield* fault(
      name,
      `Cannot read the time zone of ${source}.${column}.`,
    );
  return row.zone;
});

// A partition key, a sorting key or an index with toDate(ts) keeps the day from
// when a row was written. If the time zone changed since, ClickHouse skips rows
// by the old day, in a batch and in its check. A read without WHERE skips none,
// so it counts more rows, whatever ClickHouse used to skip them. Both reads must
// see the same parts, or rows that arrive in between would look skipped.
export const checkVisible = Effect.fn("Backfill.checkVisible")(function* (
  { name, spec: { source, destination, range }, full }: Planned,
  copied: boolean,
) {
  const zone = daysOf(range);
  if (zone === undefined) return;
  const db = yield* Database;
  const where = predicate(range);
  const state = copied ? alreadyCopied(destination) : "Nothing was copied.";
  const same = db
    .rows(
      `SELECT (SELECT countIf(${where}) FROM ${source} WHERE ${where}) = (SELECT countIf(${where}) FROM ${source}) AS ok${consistent}, enable_shared_storage_snapshot_in_query = 1`,
      params(range.type, full),
    )
    .pipe(
      Effect.mapError((error) =>
        fault(
          name,
          `${state} Could not read ${source}.${range.column} to check that ClickHouse finds every row by its day.` +
            stoppedBy(error),
        ),
      ),
      Effect.map(([row]) =>
        Schema.is(Schema.Struct({ ok: Schema.Literals([1, true]) }))(row),
      ),
    );
  // Stop only if the difference stays.
  if ((yield* same) || (yield* same)) return;
  return yield* fault(
    name,
    `${state} ClickHouse skips some rows of ${source} when it filters by ${dayOf(range.column, zone)}, because they were stored under another time zone. ` +
      (copied
        ? `Empty ${destination}, copy ${source} into a new table and create a new job for that under another name.`
        : `Copy ${source} into a new table and create the job for that.`),
  );
});
