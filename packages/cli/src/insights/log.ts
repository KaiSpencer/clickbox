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
  logQueries: number;
  logProbability: number;
  logMinMs: number;
  logMinType: string;
};
export type Log = { server: Server; limited: boolean; usage: Usage[] };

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
const limits = {
  max_execution_time: seconds,
  max_memory_usage: "1000000000",
  max_threads: 2,
  // An account's own profile could otherwise return part of the log.
  timeout_overflow_mode: "throw",
  read_overflow_mode: "throw",
  use_query_cache: 0,
} as const;
type Settings = Partial<typeof limits> & { readonly?: "1" };
// An account with readonly=2 cannot change readonly, and one with readonly=1
// or with constraints cannot take the limits either.
const attempts: Settings[] = [{ ...limits, readonly: "1" }, limits, {}];

const code = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? String(cause.code) : "";
const refusesSettings = (cause: unknown) =>
  ["164", "452"].includes(code(cause));

// Server messages can quote SQL, values and account names. Never print them.
function explainFailure(cause: unknown, limited: boolean) {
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
      return "Reading the query log needed more time or memory than allowed. Try a shorter period, such as --since 1d.";
  }
  if (cause instanceof Error && cause.message === "Timeout error.")
    return (
      "ClickHouse did not answer in time. Try a shorter period, such as --since 1d." +
      (limited
        ? ""
        : " The query may still be running, because this account does not accept a time limit.")
    );
  const type =
    cause instanceof Error && "type" in cause ? String(cause.type) : "";
  return /^[A-Z_]{2,80}$/.test(type)
    ? "ClickHouse could not read the query log (" + type + ")."
    : "Could not connect to ClickHouse.";
}

const usageTypes = [
  "hash String",
  "runs Float64",
  "failed Float64",
  "totalMs Float64",
  "p95Ms Float64",
  "readRows Float64",
  "readBytes Float64",
  "peakMemory Float64",
  "first UInt32",
].join(", ");

// One statement, because a load balancer can send two to different servers.
// Floats, because servers differ in whether JSON quotes 64-bit integers.
// event_date is the partition and sorting key, so older days are not read.
const statement = (period: number) => `SELECT
  hostName() AS name, currentDatabase() AS database, version() AS version,
  toUInt32(now()) AS now,
  toUInt8(getSetting('log_queries')) AS logQueries,
  toFloat64(getSetting('log_queries_probability')) AS logProbability,
  toFloat64(getSetting('log_queries_min_query_duration_ms')) AS logMinMs,
  toString(getSetting('log_queries_min_type')) AS logMinType,
  toJSONString(CAST(groupArray(usage), 'Array(Tuple(${usageTypes}))')) AS usages
FROM (
  SELECT tuple(
    extract(query_id, '^clickbox-([0-9a-f]{16})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') AS hash,
    count(),
    countIf(type != 'QueryFinish'),
    sum(query_duration_ms),
    quantileTDigest(0.95)(query_duration_ms),
    sum(read_rows),
    sum(read_bytes),
    max(memory_usage),
    min(event_time)
  ) AS usage
  FROM system.query_log
  WHERE event_date >= toDate(now() - INTERVAL ${period} SECOND)
    AND event_time >= now() - INTERVAL ${period} SECOND
    AND type != 'QueryStart' AND is_initial_query
    AND current_database = currentDatabase()
  GROUP BY hash
)`;

export const readLog = Effect.fn("Insights.readLog")(function* (
  period: number,
) {
  const read = yield* reader;
  let limited = true;
  const query = Effect.gen(function* () {
    for (const settings of attempts) {
      limited = "max_execution_time" in settings;
      const answer = yield* Effect.result(read(statement(period), settings));
      if (answer._tag === "Failure") {
        if (limited && refusesSettings(answer.failure.cause)) continue;
        return yield* Effect.fail(answer.failure);
      }
      const [row] = answer.success as [Server & { usages: string }];
      const { usages, ...server } = row;
      const usage = JSON.parse(usages) as Usage[];
      return { server, limited, usage } satisfies Log;
    }
    return yield* Effect.die(new Error("No settings left to try"));
  });
  return yield* query.pipe(
    Effect.mapError(
      (error) => new LogError(explainFailure(error.cause, limited)),
    ),
  );
});
