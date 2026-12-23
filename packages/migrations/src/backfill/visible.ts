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

type Rows = {
  readonly source: string;
  readonly destination: string;
  readonly column: string;
  // What the filter compares, such as ts or toDate(ts).
  readonly key: string;
  readonly where: string;
  readonly bounds: Record<string, string>;
};
export const rowsOf = ({
  spec: { source, destination, range },
  full,
}: Planned): Rows => {
  const zone = daysOf(range);
  return {
    source,
    destination,
    column: range.column,
    key: zone === undefined ? range.column : dayOf(range.column, zone),
    where: predicate(range),
    bounds: params(range.type, full),
  };
};

// A partition key, a sorting key or an index with toDate(ts) keeps the day from
// when a row was written. If the time zone changed since, ClickHouse skips rows
// by the old day, in a batch and in its check, also for a filter on ts itself.
// A read without WHERE skips none, so it counts more rows, whatever ClickHouse
// used to skip them. Both reads must see the same parts, or rows that arrive in
// between would look skipped.
export const checkVisible = Effect.fn("Backfill.checkVisible")(function* (
  name: string,
  { source, destination, column, key, where, bounds }: Rows,
  copied: boolean,
) {
  const db = yield* Database;
  const state = copied ? alreadyCopied(destination) : "Nothing was copied.";
  const same = db
    .rows(
      `SELECT (SELECT countIf(${where}) FROM ${source} WHERE ${where}) = (SELECT countIf(${where}) FROM ${source}) AS ok${consistent}, enable_shared_storage_snapshot_in_query = 1` +
        // A profile can refuse every query that uses no index.
        ", force_primary_key = 0, force_index_by_date = 0",
      bounds,
    )
    .pipe(
      Effect.mapError((error) =>
        fault(
          name,
          `${state} Could not read ${source}.${column} to check that ClickHouse finds every row of the range.` +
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
    `${state} ClickHouse skips some rows of ${source} when it filters by ${key}, because they were stored under another time zone. ` +
      (copied
        ? `Empty ${destination}, copy ${source} into a new table and create a new job for that under another name.`
        : `Copy ${source} into a new table and create the job for that.`),
  );
});
