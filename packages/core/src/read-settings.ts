import type { DatabaseError } from "./database.ts";

// With other values, ClickHouse can leave out rows, or bring back deleted or old
// ones, without an error. So every read sends these, and a part of a list never
// passes for the whole. They are the defaults of ClickHouse. A SETTINGS clause in
// a query still wins.
export const readSettings: Record<string, string> = {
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
  // ClickHouse shows 0 for this inside every query, so nothing can ask for it.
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
  // Projections, and grouping by stored order, can use a day that was computed in
  // an older time zone. See "Stored values" in the design notes.
  optimize_aggregation_in_order: "0",
};
// Older servers refuse a query that names it.
export const newerReadSettings: Record<string, string> = { page: "0" };

// `limit = 0` is not accepted while the user has a page.
export const needsNoPage = ({ reason, cause }: DatabaseError) =>
  reason === "BAD_ARGUMENTS" &&
  cause instanceof Error &&
  /Setting `page` requires `limit` to be set/.test(cause.message);

/** What to do if the server does not let the account change a setting. */
export function refusedSetting({ operation, reason, cause }: DatabaseError) {
  if (
    !/^(?:SETTING_CONSTRAINT_VIOLATION|READONLY)$/.test(reason ?? "") ||
    !(cause instanceof Error)
  )
    return undefined;
  // The message can hold more than the name, such as values.
  const found = /\b[Ss]etting '?(\w+)|'(\w+)' setting/.exec(cause.message);
  const name = found?.[1] ?? found?.[2];
  if (!name) return undefined;
  // Newer servers have only one analyzer, whatever the account may change.
  if (
    /\bSetting '(enable|allow_experimental)_analyzer' cannot be disabled\b/.test(
      cause.message,
    )
  )
    return `This server does not accept ${name} = 0. Remove it wherever it is set: in CLICKBOX_URL, in the statement, or for the account and in its settings profile.`;
  const value =
    operation === "query"
      ? { ...readSettings, ...newerReadSettings }[name]
      : undefined;
  return value === undefined
    ? `The server does not let this account change the setting ${name}, which this request sets. Allow it for the account or in its settings profile, or use another account.`
    : `Clickbox reads with ${name} = '${value}', because other values can hide rows without an error, and the server does not let this account change it. Set ${name} = '${value}' for the account or in its settings profile, or allow the change there.`;
}
