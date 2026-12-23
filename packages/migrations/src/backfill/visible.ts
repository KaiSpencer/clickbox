import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { limitOf, stoppedBy } from "../attempt.ts";
import { fault } from "../changes.ts";
import { consistent } from "../journal.ts";
import type { Planned } from "./planner.ts";
import { params, predicate } from "./ranges.ts";

type Next = "start" | "resume" | "reverify";
const stateOf = (destination: string, next: Next) =>
  ({
    start: "Nothing was copied.",
    resume: `${destination} already has rows of this job, but they are not verified.`,
    reverify: `${destination} was not changed.`,
  })[next];

type Node = { readonly [key: string]: unknown };
const nodes = (value: unknown): Node[] =>
  value && typeof value === "object"
    ? [
        ...(Array.isArray(value) ? [] : [value as Node]),
        ...Object.values(value).flatMap(nodes),
      ]
    : [];
// The column that the filter of a job reads. An alias anywhere in the query wins
// over a column of the source with the same name. Nothing if it is not a column.
export const filterColumn = (ast: unknown, source: string, key: string) => {
  const aliases = (name: string) => nodes(ast).filter((n) => n.alias === name);
  const columns = new Set(
    aliases(key).map((n) =>
      n.type !== "Identifier"
        ? undefined
        : !Array.isArray(n.name_parts)
          ? n.name
          : n.name_parts.length === 2 && n.name_parts[0] === source
            ? n.name_parts[1]
            : undefined,
    ),
  );
  if (!columns.size) return key;
  const [column] = columns;
  if (columns.size > 1 || typeof column !== "string") return;
  // Not a chain of aliases, and safe to quote.
  return /^\w+$/.test(column) && (column === key || !aliases(column).length)
    ? column
    : undefined;
};

type Rows = {
  readonly source: string;
  readonly destination: string;
  // What the WHERE of the job says, and the column that it reads.
  readonly key: string;
  readonly column: string | undefined;
  readonly where: (column: string) => string;
  readonly bounds: Record<string, string>;
};
export const rowsOf = ({
  spec: { source, destination, range },
  column,
  full,
}: Planned): Rows => ({
  source,
  destination,
  key: range.column,
  column,
  where: (column) => predicate({ ...range, column }),
  bounds: params(range.type, full),
});

// Why the comparison has no result. It only reads, so it can always run again,
// and a missing result says nothing about the rows.
const unfinished = (error: Parameters<typeof limitOf>[0], next: Next) => {
  const limit = limitOf(error);
  const why = limit
    ? `${stoppedBy(error)} It found nothing wrong, but it did not finish. Raise the limit in the settings profile, for your ClickHouse user` +
      (limit.setting
        ? ` or in the connection URL with clickhouse_setting_${limit.setting}.`
        : ".")
    : error.reason
      ? ` ClickHouse answered with ${error.reason}. Fix that first.`
      : " No answer came back, because the connection was lost or timed out. It was only a read, so it can run again.";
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
  { source, destination, key, column: read, where: filter, bounds }: Rows,
  // How the job continues if this stops it. Before "start", nothing is copied.
  next: Next,
) {
  const db = yield* Database;
  const copied = next !== "start";
  const state = stateOf(destination, next);
  if (read === undefined)
    return yield* fault(
      name,
      `${state} The WHERE of this job reads ${key}, which is also an alias of something else in its SELECT. Clickbox can then not check that ClickHouse finds every row. ` +
        (copied
          ? `Compare ${destination} with ${source} yourself, as described in https://clickbox.dev/docs/backfills#check-a-job-from-version-080-or-earlier. To have Clickbox check it, use another alias in a new job with an empty destination.`
          : "Use another alias, in a new job if you already tried to run this one."),
    );
  let column = read;
  // This setting reverses which of the two wins.
  if (read !== key) {
    const [row] = yield* db.rows(
      "SELECT toUInt8(getSetting('prefer_column_name_to_alias')) AS ok",
    );
    if (Schema.is(Schema.Struct({ ok: Schema.Literal(1) }))(row)) column = key;
  }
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
        `${state} Could not read ${source}.${column} to check that ClickHouse finds every row of the range.` +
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
  const wrong = `An index of ${source} holds wrong values: either it still has the files of a dropped index with the same name, or its rows were stored under another time zone. Repair ${source} as described in https://clickbox.dev/docs/recovery#a-stopped-cleanup`;
  const moved = "These rows were stored under another time zone.";
  const compared = `Do not empty ${destination}, because it can have newer rows. The job may have missed rows when it ran, so compare both tables as described in https://clickbox.dev/docs/backfills#check-a-job-from-version-080-or-earlier.`;
  const advice = {
    start: index
      ? `${wrong}, then run the same command again.`
      : `${moved} Copy ${source} into a new table and create the job for that.`,
    resume: index
      ? `${wrong}, then empty ${destination} and create a new job under another name.`
      : `${moved} Empty ${destination}, copy ${source} into a new table and create a new job for that under another name.`,
    reverify: index
      ? `${wrong}, then reverify. ${compared}`
      : `${moved} ${compared}`,
  }[next];
  return yield* fault(
    name,
    `${state} ClickHouse skips some rows of ${source} when it filters by ${column}. ` +
      (index === undefined
        ? "See https://clickbox.dev/docs/backfills#if-clickhouse-skips-rows for the possible causes and what to do."
        : advice),
  );
});
