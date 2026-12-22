import { reader } from "@clickbox/core";
import * as Effect from "effect/Effect";

/** One imported file version, or everything without a tag when hash is empty. */
export type Usage = {
  hash: string;
  runs: number;
  failed: number;
  totalMs: number;
  p95Ms: number;
  readRows: number;
  readBytes: number;
  peakMemory: number;
  /** Unix seconds. */
  first: number;
};
export type Server = {
  name: string;
  database: string;
  version: string;
  /** Unix seconds. */
  now: number;
  logQueries: boolean;
  logProbability: number;
  logMinMs: number;
  logMinType: string;
  /** The account lets ClickHouse return part of a result as if complete. */
  mayStopEarly: boolean;
};
export type Log = {
  server: Server;
  /** Whether these limits or tighter ones applied, ours or the account's. */
  limits: { time: boolean; memory: boolean; threads: boolean };
  usage: Usage[];
};

/** A message that is safe to print. */
export class LogError extends Error {}

// Everything the command reads. The query and exception columns hold parameter
// values, so an account does not need access to them, and gets none here.
export const columns = [
  "event_date",
  "event_time",
  "type",
  "is_initial_query",
  "query_id",
  "current_database",
  "query_duration_ms",
  "read_rows",
  "read_bytes",
  "memory_usage",
];

const seconds = 20;
const memory = 1_000_000_000;
const threads = 2;
const wanted = {
  readonly: "1",
  max_execution_time: seconds,
  max_memory_usage: String(memory),
  max_threads: threads,
  // An account's own profile could otherwise return part of the log.
  timeout_overflow_mode: "throw",
  read_overflow_mode: "throw",
  read_overflow_mode_leaf: "throw",
  group_by_overflow_mode: "throw",
  use_query_cache: 0,
} as const;
type Settings = { [name: string]: string | number };

// What this account may change, and between which values. One row, because an
// account can be limited to that.
const describeSettings = `SELECT arrayStringConcat(groupArray(concat(
    name, ' ', toString(readonly), ' ', ifNull(toString(min), ''), ' ', ifNull(toString(max), '')
  )), '\\n') AS lines
FROM system.settings WHERE name IN (${Object.keys(wanted)
  .map((name) => `'${name}'`)
  .join(", ")})`;
const parseConstraint = (line: string): Constraint => {
  const [name, readonly, min, max] = line.split(" ");
  return {
    name: name!,
    readonly: readonly!,
    min: min || null,
    max: max || null,
  };
};
type Constraint = {
  name: string;
  min: string | null;
  max: string | null;
  readonly: string;
};
/** The wanted settings that an account accepts, moved into its allowed range. */
export function fit(constraints: Constraint[]) {
  const settings: Settings = {};
  for (const { name, min, max, readonly } of constraints) {
    const value = (wanted as Settings)[name];
    if (value === undefined || readonly !== "0") continue;
    if (!name.startsWith("max_")) {
      // One that the account restricts must not cost us the others.
      if (min === null && max === null) settings[name] = value;
    } else if (max !== null && Number(max) < Number(value))
      settings[name] = max;
    else if (min !== null && Number(min) > Number(value)) settings[name] = min;
    else settings[name] = value;
  }
  return settings;
}

const code = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? String(cause.code) : "";
const refusesSettings = (cause: unknown) =>
  ["164", "452"].includes(code(cause));

// Server messages can quote SQL, values and account names. Never print them.
export function explainFailure(cause: unknown, limited: boolean) {
  switch (code(cause)) {
    case "497":
      return (
        "This account cannot read the query log. Ask an administrator to run\n  GRANT SELECT(" +
        columns.join(", ") +
        ") ON system.query_log TO <account>"
      );
    case "60":
      return "This server has no system.query_log. Query logging may be off, or nothing has been logged yet.";
    case "81":
      return "The database in CLICKBOX_URL does not exist on this server.";
    case "192":
    case "193":
    case "194":
    case "516":
      return "ClickHouse refused the credentials in CLICKBOX_URL.";
    case "158":
    case "159":
    case "160":
    case "241":
    case "307":
      return "Reading the query log needed more time, memory or rows than allowed. Try a shorter period, such as --since 1d.";
  }
  if (cause instanceof Error && cause.message === "Timeout error.")
    return (
      "ClickHouse did not answer in time. Try a shorter period, such as --since 1d." +
      (limited
        ? ""
        : " The query may still be running, because this account does not accept a time limit.")
    );
  return /^\d{1,5}$/.test(code(cause))
    ? "ClickHouse could not read the query log (error code " +
        code(cause) +
        ")."
    : "Could not connect to ClickHouse.";
}

// The values of each Usage, in the order that parseUsage reads them.
const measures = [
  "extract(query_id, '^clickbox-([0-9a-f]{16})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') AS hash",
  "toString(count())",
  "toString(countIf(type != 'QueryFinish'))",
  "toString(sum(query_duration_ms))",
  "toString(toUInt64(quantileTDigest(0.95)(query_duration_ms)))",
  "toString(sum(read_rows))",
  "toString(sum(read_bytes))",
  "toString(max(memory_usage))",
  "toString(toUnixTimestamp(min(event_time)))",
].join(",\n    ");
function parseUsage(line: string): Usage {
  const [hash, ...values] = line.split(" ");
  const [runs, failed, totalMs, p95Ms, readRows, readBytes, peakMemory, first] =
    values.map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  return {
    hash: hash!,
    runs,
    failed,
    totalMs,
    p95Ms,
    readRows,
    readBytes,
    peakMemory,
    first,
  };
}

const setting = (name: string) => `toString(getSetting('${name}'))`;
const isSet = (name: string) => `toFloat64(getSetting('${name}')) > 0`;
const isWithin = (name: string, most: number) =>
  `toFloat64(getSetting('${name}')) > 0 AND toFloat64(getSetting('${name}')) <= ${most}`;

// One statement, because a load balancer can send two to different servers.
// Everything is text, because settings of the account change how JSON shows
// numbers and tuples. event_date is the partition and sorting key, so older
// days are not read. It is in the time zone of the server, not of the account.
const statement = (period: number) => `SELECT
  hostName() AS name, currentDatabase() AS database, version() AS version,
  toString(toUnixTimestamp(now())) AS now,
  ${setting("log_queries")} IN ('1', 'true') ? '1' : '0' AS logQueries,
  ${setting("log_queries_probability")} AS logProbability,
  toString(toFloat64(getSetting('log_queries_min_query_duration_ms'))) AS logMinMs,
  ${setting("log_queries_min_type")} AS logMinType,
  (${isSet("max_execution_time")} AND ${setting("timeout_overflow_mode")} != 'throw')
    OR ((${isSet("max_rows_to_read")} OR ${isSet("max_bytes_to_read")})
      AND ${setting("read_overflow_mode")} != 'throw')
    OR ((${isSet("max_rows_to_read_leaf")} OR ${isSet("max_bytes_to_read_leaf")})
      AND ${setting("read_overflow_mode_leaf")} != 'throw')
    OR (${isSet("max_rows_to_group_by")} AND ${setting("group_by_overflow_mode")} != 'throw')
    ? '1' : '0' AS mayStopEarly,
  ${isWithin("max_execution_time", seconds)} ? '1' : '0' AS timeLimit,
  ${isWithin("max_memory_usage", memory)} ? '1' : '0' AS memoryLimit,
  ${isWithin("max_threads", threads)} ? '1' : '0' AS threadLimit,
  (SELECT arrayStringConcat(groupArray(line), '\n') FROM (
  SELECT arrayStringConcat([
    ${measures}
  ], ' ') AS line
  FROM system.query_log
  WHERE event_date >= toDate(now() - INTERVAL ${period} SECOND, serverTimezone())
    AND event_time >= now() - INTERVAL ${period} SECOND
    AND type != 'QueryStart' AND is_initial_query
    AND current_database = currentDatabase()
  GROUP BY hash
)) AS lines`;

// A setting can make lines null instead of empty when nothing is logged.
type Row = Record<
  keyof Server | "timeLimit" | "memoryLimit" | "threadLimit",
  string
> & { lines: string | null };

export const readLog = Effect.fn("Insights.readLog")(function* (
  period: number,
) {
  const read = yield* reader;
  let settings: Settings = wanted;
  const query = Effect.gen(function* () {
    const attempt = Effect.suspend(() => read(statement(period), settings));
    const refused = (error: { cause: unknown }) => refusesSettings(error.cause);
    const [row] = (yield* attempt.pipe(
      Effect.catchIf(refused, () =>
        read(describeSettings, {}).pipe(
          Effect.flatMap((rows) => {
            const [{ lines }] = rows as [{ lines: string }];
            settings = fit(lines.split("\n").map(parseConstraint));
            return attempt;
          }),
        ),
      ),
      Effect.catchIf(refused, () => {
        settings = {};
        return attempt;
      }),
    )) as [Row];
    return {
      server: {
        name: row.name,
        database: row.database,
        version: row.version,
        now: Number(row.now),
        logQueries: row.logQueries === "1",
        logProbability: Number(row.logProbability),
        logMinMs: Number(row.logMinMs),
        logMinType: row.logMinType,
        mayStopEarly: row.mayStopEarly === "1",
      },
      limits: {
        time: row.timeLimit === "1",
        memory: row.memoryLimit === "1",
        threads: row.threadLimit === "1",
      },
      usage: row.lines ? row.lines.split("\n").map(parseUsage) : [],
    } satisfies Log;
  });
  return yield* query.pipe(
    Effect.mapError(
      (error) =>
        new LogError(
          explainFailure(error.cause, "max_execution_time" in settings),
        ),
    ),
  );
});
