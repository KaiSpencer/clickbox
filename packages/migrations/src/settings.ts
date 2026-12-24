import { Database, DatabaseError, type DatabaseShape } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";

// With other values, ClickHouse can leave out rows, or bring back deleted or old
// ones, without an error. An insert and its check would then be wrong in the
// same way. The query cache can answer a check with an older result.
export const safeSettings: Record<string, string> = {
  read_overflow_mode: "throw",
  read_overflow_mode_leaf: "throw",
  group_by_overflow_mode: "throw",
  sort_overflow_mode: "throw",
  result_overflow_mode: "throw",
  timeout_overflow_mode: "throw",
  timeout_overflow_mode_leaf: "throw",
  set_overflow_mode: "throw",
  join_overflow_mode: "throw",
  transfer_overflow_mode: "throw",
  distinct_overflow_mode: "throw",
  limit: "0",
  offset: "0",
  // These also change which rows a plain SELECT returns: only the newest version,
  // no new parts, one share for each replica, or none that break a constraint
  // which was added after them.
  final: "0",
  ignore_cold_parts_seconds: "0",
  parallel_replicas_count: "0",
  optimize_using_constraints: "0",
  // A count of no rows would give no row instead of 0.
  empty_result_for_aggregation_by_empty_set: "0",
  additional_table_filters: "{}",
  additional_result_filter: "",
  apply_deleted_mask: "1",
  apply_patch_parts: "1",
  skip_unavailable_shards: "0",
  use_query_cache: "0",
  // Remembers which rows a filter found, also after their values changed.
  use_query_condition_cache: "0",
  // Projections, and grouping by stored order or partition, can use a day that
  // was computed in an older time zone. See "Stored values" in the design notes.
  optimize_use_projections: "0",
  optimize_use_implicit_projections: "0",
  optimize_aggregation_in_order: "0",
  allow_aggregate_partitions_independently: "0",
};

// Not checked below. Except for `limit`, they cannot change what a read of a
// journal returns: it is a MergeTree table
// without projections, only gets new rows, and nothing groups them. So accounts
// that may not change settings can keep their values, which are often the
// defaults of the server.
const harmless = new Set([
  "final",
  "use_query_condition_cache",
  "optimize_use_projections",
  "optimize_use_implicit_projections",
  "optimize_aggregation_in_order",
  "allow_aggregate_partitions_independently",
  // ClickHouse reports 0 for this one inside a query, whatever it is. So
  // `Journal.read` compares the number of rows instead.
  "limit",
]);
const journalSettings = Object.entries(safeSettings).filter(
  ([name]) => !harmless.has(name),
);
// One row, so that no limit can cut the answer. A setting that the server does
// not know cannot change a result, so it counts as right.
const currentSettings =
  "SELECT [" +
  journalSettings
    .map(
      ([name, value]) => `toString(getSettingOrDefault('${name}', '${value}'))`,
    )
    .join(", ") +
  "] AS current";
const decodeCurrent = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ current: Schema.Array(Schema.String) })),
);
const bools: Record<string, string> = { false: "0", true: "1" };
const wrongSettings = Effect.fn("Settings.wrong")(function* (
  db: DatabaseShape,
) {
  const [row] = yield* decodeCurrent(yield* db.rows(currentSettings));
  return journalSettings.flatMap(([name, value], i) => {
    // Without a row, `offset` or a filter has removed even this one.
    const now = row?.current[i];
    return now !== undefined && (bools[now] ?? now) === value
      ? []
      : [{ name, value, now }];
  });
});

// The server refused a query, so the answer is `instead`. Without a reason, it
// did not answer at all.
export const ifRefused = <A, E, R>(
  query: Effect.Effect<A, E | DatabaseError, R>,
  instead: A,
) =>
  Effect.catch(query, (error) =>
    error instanceof DatabaseError && error.reason !== undefined
      ? Effect.succeed(instead)
      : Effect.fail(error),
  );
const connections = new WeakMap<DatabaseShape, DatabaseShape>();
// A connection that reads all rows of a journal. With a part of the history,
// Clickbox could send a statement again. Only the settings that are wrong are
// changed, because some accounts may not change any.
export const wholeJournals = Effect.fn("Settings.wholeJournals")(function* (
  journal: string,
) {
  const db = yield* Database;
  const known = connections.get(db);
  if (known) return known;
  // Only stand-ins in tests have no settings.
  if (!db.withSettings) return db;
  const wrong = yield* wrongSettings(db);
  let whole = db;
  if (wrong.length) {
    whole = db.withSettings(
      Object.fromEntries(wrong.map(({ name, value }) => [name, value])),
    );
    const left = yield* ifRefused(wrongSettings(whole), wrong);
    if (left.length)
      return yield* fault(
        journal,
        "The settings of your ClickHouse user can cut the history in this table short without an error, and the server does not let Clickbox change them. Set " +
          left
            // Only these two can remove the row with the values.
            .filter(
              ({ name, now }) =>
                now !== undefined ||
                name === "offset" ||
                name === "additional_result_filter",
            )
            .map(
              ({ name, value, now }) =>
                `${name} = '${value}'` +
                (now === undefined ? "" : ` (now '${now}')`),
            )
            .join(", ") +
          " for this user.",
      );
  }
  connections.set(db, whole);
  return whole;
});
