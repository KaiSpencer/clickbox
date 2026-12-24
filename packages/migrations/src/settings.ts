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

// Not checked below. They cannot change what a read of a journal returns: it is a
// local MergeTree table without projections or constraints, only gets new rows,
// and nothing groups, sorts or joins them. The history is also a single row of
// the result, which `limit` cannot cut. A setting that removes it is noticed. So
// accounts that may not change settings can keep their values, which are often
// the defaults of the server.
const harmless = new Set([
  "limit",
  "offset",
  "additional_result_filter",
  "result_overflow_mode",
  "group_by_overflow_mode",
  "sort_overflow_mode",
  "join_overflow_mode",
  "distinct_overflow_mode",
  "transfer_overflow_mode",
  "final",
  "skip_unavailable_shards",
  "optimize_using_constraints",
  "use_query_condition_cache",
  "optimize_use_projections",
  "optimize_use_implicit_projections",
  "optimize_aggregation_in_order",
  "allow_aggregate_partitions_independently",
]);
const journalSettings = Object.entries(safeSettings).filter(
  ([name]) => !harmless.has(name),
);
// A setting that the server does not know cannot change a result, so it counts
// as right.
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
export const noRow = (journal: string) =>
  fault(
    journal,
    "The settings of your ClickHouse user remove the row that this read of the history always returns. Set offset, page, filter, additional_result_filter and empty_result_for_aggregation_by_empty_set back to their defaults for this user.",
  );
const bools: Record<string, string> = { false: "0", true: "1" };
const wrongSettings = Effect.fn("Settings.wrong")(function* (
  db: DatabaseShape,
  journal: string,
) {
  const rows = yield* db.rows(currentSettings).pipe(
    // A filter of the user names a column that this query does not have.
    Effect.catchIf(
      (error) => error.reason === "UNKNOWN_IDENTIFIER",
      () => noRow(journal),
    ),
  );
  const [row] = yield* decodeCurrent(rows);
  if (!row) return yield* noRow(journal);
  return journalSettings.flatMap(([name, value], i) => {
    const now = row.current[i] ?? "";
    return (bools[now] ?? now) === value ? [] : [{ name, value, now }];
  });
});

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
  const wrong = yield* wrongSettings(db, journal);
  let whole = db;
  if (wrong.length) {
    whole = db.withSettings(
      Object.fromEntries(wrong.map(({ name, value }) => [name, value])),
    );
    const left = yield* wrongSettings(whole, journal).pipe(
      Effect.catchIf(
        (error) =>
          error instanceof DatabaseError &&
          /^(SETTING_CONSTRAINT_VIOLATION|READONLY)$/.test(error.reason ?? ""),
        () => Effect.succeed(wrong),
      ),
    );
    if (left.length)
      return yield* fault(
        journal,
        "The settings of your ClickHouse user can cut the history in this table short without an error, and the server does not let Clickbox change them. Set " +
          left
            .map(
              ({ name, value, now }) => `${name} = '${value}' (now '${now}')`,
            )
            .join(", ") +
          " for this user.",
      );
  }
  connections.set(db, whole);
  return whole;
});
