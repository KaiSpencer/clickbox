import {
  Database,
  DatabaseError,
  newerReadSettings,
  readSettings,
  type DatabaseShape,
} from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";

// What a copy, a swap and their checks need. Every read already has the first
// ones. An insert and its check would otherwise be wrong in the same way.
export const safeSettings: Record<string, string> = {
  ...readSettings,
  // Remembers which rows a filter found, also after their values changed.
  use_query_condition_cache: "0",
  // Projections, and grouping by partition, can use a day that was computed in an
  // older time zone. See "Stored values" in the design notes.
  optimize_use_projections: "0",
  optimize_use_implicit_projections: "0",
  allow_aggregate_partitions_independently: "0",
};

export const knownSettings = Effect.fn("Settings.known")(function* (
  db: DatabaseShape,
) {
  const all = { ...safeSettings, ...newerReadSettings };
  if (!db.withSettings) return all;
  const answer = yield* Effect.result(
    db.withSettings(newerReadSettings).rows("SELECT 1"),
  );
  return answer._tag === "Failure" &&
    answer.failure.reason === "UNKNOWN_SETTING"
    ? safeSettings
    : all;
});

// ClickHouse 26.8 and later have `filter`, which removes rows of every result.
// Over HTTP, every other filter is added to the one of the user, so nothing can
// clear it. It can also fail, because it does not fit the columns of a query.
const unfit = (reason = "") =>
  /^(UNKNOWN_IDENTIFIER|ILLEGAL_TYPE_OF_\w+|NO_COMMON_TYPE)$/.test(reason);
export const filterColumn =
  "toString(getSettingOrDefault('filter', '')) AS filter";
const isUnfiltered = Schema.is(
  Schema.Tuple([
    Schema.StructWithRest(Schema.Struct({ filter: Schema.Literal("") }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ]),
);
const ask = "SELECT " + filterColumn;
/**
 * Runs a query that returns one row with `filterColumn`, and stops if the user
 * has a filter. The same query has to ask, because the filter could change
 * before another one.
 */
export const unfiltered = Effect.fn("Settings.unfiltered")(function* <E, R>(
  name: string,
  query: Effect.Effect<readonly unknown[], DatabaseError | E, R>,
) {
  const answer = yield* Effect.result(query);
  if (answer._tag === "Failure") {
    const error: unknown = answer.failure;
    if (!(error instanceof DatabaseError) || !unfit(error.reason))
      return yield* Effect.fail(answer.failure);
    // The query itself can be at fault, such as for a journal without a column.
    const alone = yield* Effect.result((yield* Database).rows(ask));
    if (alone._tag === "Failure" && !unfit(alone.failure.reason))
      return yield* Effect.fail(alone.failure);
    if (alone._tag === "Success" && isUnfiltered(alone.success))
      return yield* Effect.fail(answer.failure);
  } else if (isUnfiltered(answer.success)) return answer.success[0];
  return yield* fault(
    name,
    "Your ClickHouse user has the setting filter, which can hide rows from Clickbox without an error, and Clickbox cannot turn it off. Set filter = '' for this user or in its settings profile. Then run the same command again. A job that has started continues where it stopped.",
  );
});
export const refuseFilter = (db: DatabaseShape, name: string) =>
  unfiltered(name, db.rows(ask)).pipe(Effect.provideService(Database, db));
