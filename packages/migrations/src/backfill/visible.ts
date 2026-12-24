import { Database } from "@clickbox/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { limitOf, stoppedBy } from "../attempt.ts";
import { fault } from "../changes.ts";
import { consistent } from "../journal.ts";
import type { Planned } from "./planner.ts";
import { filtered, params, predicate } from "./ranges.ts";

// Whether the user's own connection applies FINAL to every table. Jobs turn it
// off, so they stop first: someone may rely on it.
export const FinalIsOn = Context.Reference<boolean>("clickbox/FinalIsOn", {
  defaultValue: () => false,
});
export const readFinal = Effect.gen(function* () {
  const rows = yield* (yield* Database).rows(
    "SELECT value FROM system.settings WHERE name = 'final'",
  );
  // Another answer than a plain 0 is no proof that it is off.
  return !Schema.is(
    Schema.Tuple([Schema.Struct({ value: Schema.Literal("0") })]),
  )(rows);
});
export const checkFinal = Effect.fn("Backfill.checkFinal")(function* (
  name: string,
  { source, destination }: Rows,
  next: Next,
) {
  if (next !== "reverify" && (yield* FinalIsOn))
    return yield* fault(
      name,
      `${stateOf(destination, next)} The setting final is on for your ClickHouse user or in CLICKBOX_URL, so your queries read only the newest version of a row. A backfill reads every stored row of ${source}, as a live view does. If that is what you want, add clickhouse_setting_final=0 to CLICKBOX_URL. Otherwise see https://clickbox.dev/docs/backfills#tables-that-need-final.`,
    );
});

type Next = "start" | "resume" | "reverify";
export const stateOf = (destination: string, next: Next) =>
  ({
    start: "Nothing was copied.",
    resume: `${destination} already has rows of this job, but they are not verified.`,
    reverify: `${destination} was not changed.`,
  })[next];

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

// Nodes that use a name and never give it to something else.
const uses = ["Identifier", "Function", "TableIdentifier", "QueryParameter"];
// The parts of a query that can't leave out rows. A second filter, such as
// PREWHERE, HAVING, SAMPLE or the ON of a join, can skip other rows than the
// range does, and the comparison would not see that.
const parts: Record<string, readonly string[]> = {
  SelectQuery: [
    "with",
    "select",
    "tables",
    "group_by",
    "group_by_all",
    "order_by",
  ],
  TablesInSelectQueryElement: ["table_expression", "array_join"],
  TableExpression: ["database_and_table_name", "table_function", "subquery"],
};
// ClickHouse can run these for each partition alone. After a new time zone, the
// rows of one key or one day can lie in two partitions, and the result is wrong
// without any skipped row. Settings turn that off, but every version can add
// another one. GROUP BY has only one such setting, which is off for all jobs.
const refused = (node: Record<string, unknown>) =>
  node.final
    ? "FINAL. A backfill can't use it: after a time zone change, ClickHouse can keep several versions of a row"
    : node.distinct
      ? "DISTINCT. After a time zone change, ClickHouse can then write rows twice. Use GROUP BY instead"
      : node.is_window_function
        ? "a window function. After a time zone change, ClickHouse can then calculate it from only some of the rows. Calculate it when you query the destination instead"
        : "list_of_modes" in node || node.type === "SelectIntersectExceptQuery"
          ? "UNION, INTERSECT or EXCEPT in a subquery. Copy the rows that you need into another table instead"
          : undefined;
/**
 * Why the rows of a job may not depend only on its range and on the column of
 * the source with this name, or nothing if they surely do. An alias, a REPLACE,
 * the prefix of an APPLY or a list of column aliases can give the name to
 * another value, and `WITH source AS (SELECT …)` can replace the source itself.
 * The rules for that depend on settings and on the version. So any of them stops
 * the job, wherever it is, as does anything else with that name that is not
 * known here. Not even `source.key AS key` is sure, because a column can have a
 * dot in its name.
 */
export const unclear = (ast: unknown, key: string): string | undefined => {
  // The planner has already compared the one WHERE that a job must have.
  let ranges = 0;
  let clause: string | undefined;
  const sure = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return true;
    if (Array.isArray(node)) return node.every(sure);
    const { type, name, alias } = node as Record<string, unknown>;
    const known = parts[String(type)];
    if ("where" in node) ranges++;
    clause = refused(node as Record<string, unknown>);
    return (
      !clause &&
      type !== "WithElement" &&
      type !== "ColumnsApplyTransformer" &&
      !("column_aliases" in node) &&
      !("parametrised_alias" in node) &&
      (!known ||
        Object.keys(node).every((k) =>
          ["type", "where", ...known].includes(k),
        )) &&
      (alias !== key || (type === "Identifier" && name === key)) &&
      (name !== key || uses.includes(String(type))) &&
      Object.values(node).every(sure)
    );
  };
  if (sure(ast) && ranges === 1) return;
  return clause
    ? `The query of this job uses ${clause}.`
    : `The WHERE of this job reads ${key}, but something else in its query can change which rows that finds.`;
};

type Rows = {
  readonly source: string;
  readonly destination: string;
  readonly column: string;
  // Every column of the WHERE, if there are more than that one.
  readonly columns?: readonly string[];
  // Why its rows may depend on more than its range.
  readonly unclear: string | undefined;
  readonly where: (column: string) => string;
  readonly bounds: Record<string, string>;
};
export const rowsOf = ({
  spec: { source, destination, range, filter },
  unclear,
  columns,
  full,
}: Planned): Rows => ({
  source,
  destination,
  column: range.column,
  columns,
  unclear,
  where: (column) => filtered(predicate({ ...range, column }), filter),
  bounds: params(range.type, full),
});

// The setting that the server doesn't let a user change.
const fixedSetting = ({ reason, cause }: Parameters<typeof limitOf>[0]) =>
  reason === "SETTING_CONSTRAINT_VIOLATION" && cause instanceof Error
    ? /\bSetting (\w+) /.exec(cause.message)?.[1]
    : undefined;

// Why the comparison has no result. It only reads, so it can always run again,
// and a missing result says nothing about the rows.
const unfinished = (error: Parameters<typeof limitOf>[0], next: Next) => {
  const limit = limitOf(error);
  const fixed = fixedSetting(error);
  const why = limit
    ? `${stoppedBy(error)} It found nothing wrong, but it did not finish. Raise the limit in the settings profile, for your ClickHouse user` +
      (limit.setting
        ? ` or in the connection URL with clickhouse_setting_${limit.setting}.`
        : ".")
    : fixed
      ? ` ClickHouse doesn't let this user change the setting ${fixed}, which this read needs. It found nothing wrong. Allow that change in the settings profile or for your ClickHouse user.`
      : error.reason
        ? ` ClickHouse answered with ${error.reason}. Fix that first.`
        : " It found nothing wrong, but no answer came back, because the connection was lost or timed out. It was only a read, so it can run again.";
  return (
    why +
    {
      start: " Then run the same command again.",
      resume:
        " Then resume. The job continues where it stopped and copies no batch twice.",
      reverify: " Then reverify. That copies nothing.",
    }[next]
  );
};

// A partition key, a sorting key or an index with toDate(ts) keeps the day from
// when a row was written. If the time zone changed since, ClickHouse skips rows
// by the old day, in a batch and in its check, also for a filter on ts itself.
// A read without WHERE skips none, so it counts more rows, whatever ClickHouse
// used to skip them. Both reads must see the same parts, or rows that arrive in
// between would look skipped.
export const checkFindsAll = Effect.fn("Backfill.checkFindsAll")(function* (
  name: string,
  {
    source,
    destination,
    column,
    columns = [column],
    unclear,
    where: filter,
    bounds,
  }: Rows,
  // How the job continues if this stops it. Before "start", nothing is copied.
  next: Next,
) {
  const db = yield* Database;
  const copied = next !== "start";
  const state = stateOf(destination, next);
  if (unclear)
    return yield* fault(
      name,
      `${state} ${unclear} See https://clickbox.dev/docs/backfills#queries-that-clickbox-cant-check. ` +
        (copied
          ? `Compare ${destination} with ${source} yourself, as described in https://clickbox.dev/docs/backfills#check-a-job-from-version-080-or-earlier. To have Clickbox check it, change the query in a new job with a new destination table.`
          : "Change the query, in a new job if you already tried to run this one."),
    );
  const where = filter("`" + column + "`");
  const compare = (settings = "") =>
    db
      .rows(
        `SELECT (SELECT countIf(${where}) FROM ${source} WHERE ${where}) = (SELECT countIf(${where}) FROM ${source}) AS ok${consistent}, enable_shared_storage_snapshot_in_query = 1` +
          // A profile can refuse every query that uses no index.
          ", force_primary_key = 0, force_index_by_date = 0" +
          settings,
        bounds,
      )
      .pipe(
        Effect.map(([row]) =>
          Schema.is(Schema.Struct({ ok: Schema.Literals([1, true]) }))(row),
        ),
      );
  const same = compare().pipe(
    Effect.mapError((error) =>
      fault(
        name,
        `${state} Could not read ${columns.map((c) => source + "." + c).join(", ")} to check that ClickHouse finds every row of ${columns.length > 1 ? "the job" : "the range"}.` +
          unfinished(error, next),
      ),
    ),
  );
  // Stop only if the difference stays.
  if ((yield* same) || (yield* same)) return;
  // Only for the advice. A skip index can be repaired in place, while rows in an
  // old partition cannot.
  const index = yield* compare(", use_skip_indexes = 0").pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const docs = "https://clickbox.dev/docs/";
  const wrong = `An index of ${source} holds wrong values: either it still has the files of a dropped index with the same name, or its rows were stored under another time zone. Repair ${source} as described in ${docs}recovery#a-stopped-cleanup`;
  const moved = "These rows were stored under another time zone.";
  const causes = `See ${docs}backfills#if-clickhouse-skips-rows for the possible causes and what to do.`;
  const kept = `Do not empty ${destination}, because it can have newer rows. The job may have missed rows when it ran, so compare both tables as described in ${docs}backfills#check-a-job-from-version-080-or-earlier.`;
  const advice = {
    start:
      index === undefined
        ? causes
        : index
          ? `${wrong}, then run the same command again.`
          : `${moved} Copy ${source} for the backfill as described in ${docs}backfills#copy-the-source.`,
    resume:
      index === undefined
        ? causes
        : index
          ? `${wrong}, then resume. If the final check then fails, fill a new destination as described in ${docs}backfills#fill-a-new-destination.`
          : `${moved} Copy ${source} for the backfill as described in ${docs}backfills#copy-the-source, and use a new destination.`,
    reverify: `${index === undefined ? causes : index ? wrong + ", then reverify." : moved} ${kept}`,
  }[next];
  return yield* fault(
    name,
    `${state} ClickHouse skips some rows of ${source} when it filters by ${columns.join(", ")}. ${advice}`,
  );
});
