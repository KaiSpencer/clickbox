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
// journal returns: it is a local MergeTree table without projections or
// constraints, only gets new rows, and nothing groups, sorts or joins them. So
// accounts that may not change settings can keep their values, which are often
// the defaults of the server.
const harmless = new Set([
  "final",
  "skip_unavailable_shards",
  "group_by_overflow_mode",
  "sort_overflow_mode",
  "join_overflow_mode",
  "distinct_overflow_mode",
  "transfer_overflow_mode",
  "optimize_using_constraints",
  "use_query_condition_cache",
  "optimize_use_projections",
  "optimize_use_implicit_projections",
  "optimize_aggregation_in_order",
  "allow_aggregate_partitions_independently",
  // ClickHouse reports 0 for this one inside a query, whatever it is. So
  // `Journal.read` compares the number of rows instead.
  "limit",
]);
const journalSettings = [
  ...Object.entries(safeSettings).filter(([name]) => !harmless.has(name)),
  // Only newer servers know it, so it cannot be in the list above.
  ["page", "0"] as const,
];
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
  // `offset`, `page` or a filter has removed even this row.
  if (!row) return undefined;
  return journalSettings.flatMap(([name, value], i) => {
    const now = row.current[i] ?? "";
    return (bools[now] ?? now) === value ? [] : [{ name, value, now }];
  });
});
// These can remove the row with the values, or make the query for it fail.
const blocking = [
  ["additional_result_filter", ""],
  ["offset", "0"],
  ["page", "0"],
] as const;

const refused = (error: unknown) =>
  error instanceof DatabaseError &&
  /^(SETTING_CONSTRAINT_VIOLATION|READONLY)$/.test(error.reason ?? "");
// The server does not let the account change a setting, so use `instead`.
export const ifRefused = <A, E, R>(query: Effect.Effect<A, E, R>, instead: A) =>
  Effect.catch(query, (error) =>
    refused(error) ? Effect.succeed(instead) : Effect.fail(error),
  );
const cannotChange = (journal: string, settings: string) =>
  fault(
    journal,
    `The settings of your ClickHouse user can cut the history in this table short without an error, and the server does not let Clickbox change them. Set ${settings} for this user.`,
  );

// Changes only what stands in the way of the values.
const readable = Effect.fn("Settings.readable")(function* (
  db: DatabaseShape,
  journal: string,
) {
  const first = yield* Effect.result(wrongSettings(db));
  if (first._tag === "Success" && first.success)
    return { db, wrong: first.success };
  // No answer, or an account that cannot read at all.
  if (
    first._tag === "Failure" &&
    (!(first.failure instanceof DatabaseError) ||
      first.failure.reason === undefined ||
      refused(first.failure))
  )
    return yield* Effect.fail(first.failure);
  let current = db;
  for (const [name, value] of blocking) {
    const next = current.withSettings!({ [name]: value });
    const result = yield* Effect.result(wrongSettings(next));
    if (result._tag === "Success") {
      if (result.success) return { db: next, wrong: result.success };
    } else if (refused(result.failure))
      return yield* cannotChange(journal, `${name} = '${value}'`);
    else if (
      result.failure instanceof DatabaseError &&
      result.failure.reason === "UNKNOWN_SETTING"
    )
      continue;
    current = next;
  }
  if (first._tag === "Failure") return yield* Effect.fail(first.failure);
  return yield* fault(
    journal,
    "ClickHouse returned no row for a query that always has one. Check the settings of your ClickHouse user.",
  );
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
  const { db: base, wrong } = yield* readable(db, journal);
  let whole = base;
  if (wrong.length) {
    whole = base.withSettings!(
      Object.fromEntries(wrong.map(({ name, value }) => [name, value])),
    );
    const left = (yield* ifRefused(wrongSettings(whole), wrong)) ?? wrong;
    if (left.length)
      return yield* cannotChange(
        journal,
        left
          .map(({ name, value, now }) => `${name} = '${value}' (now '${now}')`)
          .join(", "),
      );
  }
  connections.set(db, whole);
  return whole;
});
