import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { stoppedBy } from "../attempt.ts";
import { fault } from "../changes.ts";
import { consistent } from "../journal.ts";
import type { Planned } from "./planner.ts";
import { dayOf, daysOf, params, predicate } from "./ranges.ts";

// A projection can hold days that were computed in an older time zone. Only
// settings of the whole statement count. ClickHouse ignores these in a subquery.
export const withoutProjections = {
  optimize_use_projections: "0",
  optimize_use_implicit_projections: "0",
};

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
// by the old day, in a batch and in its check. A read without WHERE skips none.
export const checkVisible = Effect.fn("Backfill.checkVisible")(function* ({
  name,
  spec: { source, range },
  full,
}: Planned) {
  const zone = daysOf(range);
  if (zone === undefined) return;
  const db = yield* Database;
  const day = dayOf(range.column, zone);
  const where = predicate(range);
  const filtered = `SELECT ${day}, count() FROM ${source} WHERE ${where} GROUP BY ${day}`;
  const all = `SELECT ${day}, countIf(${where}) FROM ${source} GROUP BY ${day} HAVING countIf(${where}) > 0`;
  const settings = Object.entries(withoutProjections)
    .map(([setting, value]) => `, ${setting} = ${value}`)
    .join("");
  const [row] = yield* db
    .rows(
      `SELECT NOT EXISTS (${filtered} EXCEPT ALL ${all}) AND NOT EXISTS (${all} EXCEPT ALL ${filtered}) AS ok${consistent}${settings}`,
      params(range.type, full),
    )
    .pipe(
      Effect.mapError((error) =>
        fault(
          name,
          `Could not read ${source}.${range.column} to check that ClickHouse finds every row by its day. Nothing was copied.` +
            stoppedBy(error),
        ),
      ),
    );
  if (!Schema.is(Schema.Struct({ ok: Schema.Literals([1, true]) }))(row))
    return yield* fault(
      name,
      `ClickHouse skips some rows of ${source} when it filters by ${day}, because they were stored under another time zone. Nothing was copied. Copy ${source} into a new table and create the job for that.`,
    );
});
