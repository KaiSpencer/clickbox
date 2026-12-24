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

// Older servers refuse a query that names it. `limit = 0` is not accepted while it
// is set, so send both. ClickHouse 26.8 and later also have `filter`. Over HTTP,
// every other filter is added to the one of the user, so nothing can clear it.
const newerSettings: Record<string, string> = { page: "0" };
export const knownSettings = Effect.fn("Settings.known")(function* (
  db: DatabaseShape,
) {
  const all = { ...safeSettings, ...newerSettings };
  if (!db.withSettings) return all;
  const answer = yield* Effect.result(
    db.withSettings({ ...newerSettings, limit: "0" }).rows("SELECT 1"),
  );
  return answer._tag === "Failure" &&
    answer.failure.reason === "UNKNOWN_SETTING"
    ? safeSettings
    : all;
});
// A filter of the user can fail because it does not fit the columns of a query.
const unfit = (reason = "") =>
  /^(UNKNOWN_IDENTIFIER|ILLEGAL_TYPE_OF_\w+|NO_COMMON_TYPE)$/.test(reason);
/** Stops if the user has a `filter`. All other safe settings must be set. */
export const refuseFilter = Effect.fn("Settings.refuseFilter")(function* (
  db: DatabaseShape,
  name: string,
) {
  const answer = yield* Effect.result(
    db.rows("SELECT toString(getSettingOrDefault('filter', '')) AS filter"),
  );
  if (answer._tag === "Failure" && !unfit(answer.failure.reason))
    return yield* Effect.fail(answer.failure);
  const [row] =
    answer._tag === "Success"
      ? yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ filter: Schema.String })),
        )(answer.success)
      : [];
  if (row?.filter !== "")
    return yield* fault(
      name,
      "Your ClickHouse user has the setting filter, which can hide rows from Clickbox without an error, and Clickbox cannot turn it off. Set filter = '' for this user. Then run the same command again. A job that has started continues where it stopped.",
    );
});

// They cannot change what a read of a journal returns. It is a local MergeTree
// table without projections or constraints, only gets new rows, and nothing
// groups, sorts or joins them. The history is also a single row of the result,
// which `limit` cannot cut. A setting that removes it is noticed. So accounts that
// may not change settings can keep their values, which are often the defaults of
// the server.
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
// A column with the settings that were wrong for the query that has it, as
// [name, value, safe value]. A server that does not know a setting cannot use it.
export const wrongSettings =
  "arrayFilter(s -> transform(s[2], ['false', 'true'], ['0', '1'], s[2]) != s[3], [" +
  Object.entries(safeSettings)
    .filter(([name]) => !harmless.has(name))
    .map(
      ([name, value]) =>
        `['${name}', toString(getSettingOrDefault('${name}', '${value}')), '${value}']`,
    )
    .join(", ") +
  "]) AS wrong";
// Only these can leave such a query without its row.
const removesRow: Record<string, string> = {
  empty_result_for_aggregation_by_empty_set: "0",
  offset: "0",
  additional_result_filter: "",
  ...newerSettings,
};

const cannotChange = (
  journal: string,
  wrong: Record<string, string>,
  now: ReadonlyMap<string, string>,
) =>
  fault(
    journal,
    "The settings of your ClickHouse user can hide a part of this history without an error, and Clickbox could not change them for this command. Set " +
      Object.entries(wrong)
        .map(([name, value]) => {
          const current = now.get(name);
          return (
            `${name} = '${value}'` +
            (current === undefined ? "" : ` (now '${current}')`)
          );
        })
        .join(", ") +
      " for this user.",
  );
const decodeWrong = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      wrong: Schema.Array(
        Schema.Tuple([Schema.String, Schema.String, Schema.String]),
      ),
    }),
  ),
);

/**
 * Runs a query that returns one row with the column `wrongSettings`. If a setting
 * could have hidden something from it, runs it again with only those settings
 * changed, because some accounts may not change any. With a part of the history,
 * Clickbox could send a statement again.
 */
export const readWhole = Effect.fn("Settings.readWhole")(function* <E, R>(
  journal: string,
  query: (db: DatabaseShape) => Effect.Effect<readonly unknown[], E, R>,
) {
  const user = yield* Database;
  let changed: Record<string, string> = {};
  let now = new Map<string, string>();
  let again = false;
  for (;;) {
    const db =
      Object.keys(changed).length && user.withSettings
        ? user.withSettings(changed)
        : user;
    const answer = yield* Effect.result(query(db));
    let wrong: Record<string, string>;
    if (answer._tag === "Failure") {
      const error: unknown = answer.failure;
      const reason = error instanceof DatabaseError ? error.reason : undefined;
      // ClickHouse refuses to cache this query, so it did not run.
      if (
        reason?.startsWith("QUERY_CACHE_USED_WITH_") &&
        !("use_query_cache" in changed)
      ) {
        changed = { ...changed, use_query_cache: "0" };
        continue;
      }
      // An older server.
      if (reason === "UNKNOWN_SETTING" && "page" in changed) {
        const { page: _, ...others } = changed;
        changed = others;
        continue;
      }
      if (
        Object.keys(changed).length &&
        (reason === "SETTING_CONSTRAINT_VIOLATION" || reason === "READONLY")
      ) {
        // The error names the setting, if there is only one.
        const { cause } = error as DatabaseError;
        const text = cause instanceof Error ? cause.message : "";
        const named = Object.entries(changed).filter(([name]) =>
          new RegExp(`\\b${name}\\b`).test(text),
        );
        return yield* cannotChange(
          journal,
          named.length ? Object.fromEntries(named) : changed,
          now,
        );
      }
      // A filter of the user that does not fit the columns of this query.
      if (!unfit(reason) || again) return yield* Effect.fail(answer.failure);
      wrong = removesRow;
    } else {
      const rows = yield* decodeWrong(answer.success);
      if (rows.length === 1) {
        const found = rows[0]!.wrong;
        if (!found.length) return { row: answer.success[0], db };
        now = new Map(found.map(([name, value]) => [name, value]));
        wrong = Object.fromEntries(found.map(([name, , safe]) => [name, safe]));
      }
      // All others that remove the row are changed by now.
      else wrong = again ? { filter: "" } : removesRow;
    }
    if (again) return yield* cannotChange(journal, wrong, now);
    again = true;
    changed = { ...changed, ...wrong };
  }
});
