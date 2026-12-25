import { reader } from "@clickbox/core";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Order } from "./report.ts";

/** What the runs of a query cost in the period before. */
export type Previous = {
  runs: number;
  totalMs: number;
  readRows: number;
  readBytes: number;
  peakMemory: number;
};
export type Cost = Previous & {
  /** Runs that ended in an error. */
  failed: number;
  /** The part of `failed` that ClickHouse refused to start. */
  refused: number;
};
/** One version of a file, or everything without a tag when hash is empty. */
export type Usage = Cost & {
  hash: string;
  /** With runs on several servers, the highest p95 of one of them. */
  p95Ms: number;
  /** How many servers it ran on in this period. */
  servers: number;
  previous: Previous;
  /** Its first run in both periods, in Unix seconds. */
  first: number;
};
/** Runs without a tag that ClickHouse gives the same hash. */
export type Untagged = Omit<Usage, "hash"> & {
  /** Text, because it is above 2^53. */
  hash: string;
  /** Such as Select. Null when ClickHouse could not tell. */
  kind: string | null;
  /** At most `mostTables` for each server. */
  tables: string[];
};
export type Server = {
  name: string;
  version: string;
  /** Unix seconds. */
  now: number;
  /** The oldest entry of the log, or 0 if it is older than both periods. */
  logStart: number;
  logQueries: boolean;
  /** It may log only a sample. ClickHouse does not tell how large that is. */
  maySample: boolean;
  logMinMs: number;
  logMinType: string;
  /** The account lets ClickHouse return part of a result as if complete. */
  mayStopEarly: boolean;
};
export type Log = {
  database: string;
  cluster: string | undefined;
  /** The servers that were read. Only one without a cluster. */
  servers: Server[];
  /** Whether servers of the cluster can be missing from `servers`. */
  incomplete: false | "did not answer" | "unknown";
  /** Whether what `servers` says about logging can be wrong for some of them. */
  settingsHidden: boolean;
  /** False when reading the previous period too went over a limit. */
  compared: boolean;
  /** Reading both periods was given up, and the server may not have stopped. */
  abandoned: boolean;
  /** Which server was read, to recognise it behind a load balancer. */
  serverId: string;
  /** Whether these limits or tighter ones applied, ours or the account's. */
  limits: { time: boolean; memory: boolean; threads: boolean };
  usage: Usage[];
  /** Only when asked for. */
  untagged?: {
    queries: Untagged[];
    /** Whether a server had more than `mostUntagged`, and left the rest out. */
    cut: boolean;
  };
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

// Only for a list of the untagged queries. The normalized text of a query would
// tell more, but its account could then read the values too.
export const untaggedColumns = [
  "query_kind",
  "tables",
  "normalized_query_hash",
];
/** The untagged queries that each server returns, the most expensive first. */
export const mostUntagged = 10_000;
export const mostTables = 100;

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
  sort_overflow_mode: "throw",
  use_query_cache: 0,
} as const;
type Settings = { [name: string]: string | number };
// Otherwise a server of a cluster could be missing without a word.
const wantedOnCluster = { ...wanted, skip_unavailable_shards: 0 } as const;

// What this account may change, and between which values. One row, because an
// account can be limited to that.
const describeSettings = (
  settings: Settings,
) => `SELECT arrayStringConcat(groupArray(concat(
    name, ' ', toString(readonly), ' ', ifNull(toString(min), ''), ' ', ifNull(toString(max), '')
  )), '\\n') AS lines
FROM system.settings WHERE name IN (${Object.keys(settings)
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
export function fit(constraints: Constraint[], from: Settings = wanted) {
  const settings: Settings = {};
  for (const { name, min, max, readonly } of constraints) {
    const value = from[name];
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

// Zero means no limit, and can be all that an account allows.
const hasTimeLimit = (settings: Settings) =>
  Number(settings["max_execution_time"] ?? 0) > 0;

const code = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? String(cause.code) : "";
// No connection to a server of the cluster.
const isUnavailable = (cause: unknown) => code(cause) === "279";
const refusesSettings = (cause: unknown) =>
  ["164", "452"].includes(code(cause));

// Limits on time, memory, rows, bytes and the size of the result.
const overLimit = ["158", "159", "160", "241", "307", "396"];

const timedOut = (cause: unknown) =>
  cause instanceof Error && cause.message === "Timeout error.";

// Server messages can quote SQL, values and account names. Never print them.
export function explainFailure(
  cause: unknown,
  limited: boolean,
  cluster?: string,
  /** What the account can be missing. */
  missing = { columns, remote: cluster !== undefined },
) {
  if (cluster !== undefined)
    switch (code(cause)) {
      case "701":
        return `This server has no cluster ${cluster}. SELECT DISTINCT cluster FROM system.clusters lists the names.`;
      case "279":
        return `A server of cluster ${cluster} did not answer, and this account may not leave it out. Run the command without --cluster to read one server.`;
      // Also what a server without this account does, when the cluster has a
      // secret.
      case "209":
      case "210":
        return `The connection to a server of cluster ${cluster} was lost. Check that it is running, and that this account exists on every server.`;
      // The account itself was accepted before.
      case "192":
      case "193":
      case "194":
      case "516":
        return `A server of cluster ${cluster} refused the connection from another one. Check that this account exists on every server, and the secret or user of the cluster in the server configuration.`;
    }
  switch (code(cause)) {
    case "497":
      return [
        (!missing.columns.length
          ? "This account cannot read other servers."
          : missing.columns.every((name) => untaggedColumns.includes(name))
            ? "This account cannot read what --untagged needs."
            : "This account cannot read the query log.") +
          " Ask an administrator to run" +
          (cluster === undefined ? "" : " on every server"),
        ...(missing.columns.length
          ? [
              `GRANT SELECT(${missing.columns.join(", ")}) ON system.query_log TO <account>`,
            ]
          : []),
        ...(missing.remote ? ["GRANT READ ON REMOTE TO <account>"] : []),
      ].join("\n  ");
    case "60":
      return "This server has no system.query_log. Query logging may be off, or nothing has been logged yet.";
    case "81":
      return "The database in CLICKBOX_URL does not exist on this server.";
    case "192":
    case "193":
    case "194":
    case "516":
      return "ClickHouse refused the credentials in CLICKBOX_URL.";
  }
  if (overLimit.includes(code(cause)))
    return "Reading the query log needed more time, memory or rows than allowed. Try a shorter period, such as --since 1d.";
  if (timedOut(cause))
    return (
      "ClickHouse did not answer in time. Try a shorter period, such as --since 1d." +
      (cluster === undefined
        ? ""
        : ` A server of cluster ${cluster} may also hang.`) +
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

export type TableInfo = {
  engine: string;
  rows: number | null;
  ddl: string;
};
const decodeDefinition = Schema.decodeUnknownSync(DefinitionText);
/**
 * A table of the current database, if the account can see it. A load balancer
 * can send this to another server than the one that `readLog` read, which can
 * have other tables. Then it tries again a few times.
 */
export const readTable = Effect.fn("Insights.readTable")(function* (
  name: string,
  serverId: string,
) {
  for (let i = 0; i < 5; i++) {
    const read = yield* reader;
    // The aggregates return a row without a table too.
    const [row] = (yield* read(
      `SELECT ${identity} AS server, any(engine) AS engine,
  any(ifNull(toString(total_rows), '')) AS rows, any(${definitionText("create_table_query")}) AS ddl
FROM system.tables WHERE database = currentDatabase() AND name = ${quote(name)}`,
      {},
    ).pipe(
      Effect.mapError(
        (error) =>
          new LogError(
            // Only where the server restricts system tables.
            code(error.cause) === "497"
              ? "This account cannot read system.tables, which --suggest needs. Ask an administrator to run\n  GRANT SELECT ON system.tables TO <account>"
              : explainFailure(error.cause, true),
          ),
      ),
    )) as [{ server: string; engine: string; rows: string; ddl: string }];
    if (row.server !== serverId) continue;
    const { engine, rows } = row;
    const ddl = row.ddl && decodeDefinition(row.ddl);
    // A setting can make an aggregate null instead of empty. With SHOW TABLES
    // alone, ClickHouse 26.12 lists a table but leaves its definition out.
    if (!ddl) return undefined;
    return { engine, rows: rows ? Number(rows) : null, ddl } as TableInfo;
  }
  return "another server" as const;
});

const isCurrent = (period: number) =>
  `event_time >= now() - INTERVAL ${period} SECOND`;
// The values of each Usage, in the order that parseUsage reads them. A setting
// can make them null instead of 0, and joining them would leave those out.
const measures = (period: number) => {
  const now = isCurrent(period);
  const both = (value: string, combine: string) =>
    [now, `NOT (${now})`].map((when) => `${combine}If(${value}, ${when})`);
  const [time, timeBefore] = both("query_duration_ms", "sum");
  const [rows, rowsBefore] = both("read_rows", "sum");
  const [bytes, bytesBefore] = both("read_bytes", "sum");
  const [peak, peakBefore] = both("memory_usage", "max");
  return [
    `countIf(${now})`,
    `countIf(${now} AND type != 'QueryFinish')`,
    `countIf(${now} AND type = 'ExceptionBeforeStart')`,
    time,
    `toUInt64(ceil(ifNotFinite(quantileTDigestIf(0.95)(query_duration_ms, ${now}), 0)))`,
    rows,
    bytes,
    peak,
    "toUnixTimestamp(min(event_time))",
    `countIf(NOT (${now}))`,
    timeBefore,
    rowsBefore,
    bytesBefore,
    peakBefore,
  ];
};
const tag =
  "extract(query_id, '^clickbox-([0-9a-f]{16})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')";
function parseUsage(line: string): Usage {
  const [hash, ...text] = line.split(" ");
  const values = text.map(Number);
  const at = (index: number) => values[index]!;
  return {
    hash: hash!,
    runs: at(0),
    failed: at(1),
    refused: at(2),
    totalMs: at(3),
    p95Ms: at(4),
    servers: at(0) > 0 ? 1 : 0,
    readRows: at(5),
    readBytes: at(6),
    peakMemory: at(7),
    first: at(8),
    previous: {
      runs: at(9),
      totalMs: at(10),
      readRows: at(11),
      readBytes: at(12),
      peakMemory: at(13),
    },
  };
}

// Leaves out temporary tables and the inner tables of views, whose names say
// nothing, and system.one, which is what a SELECT without a table reads.
const listed = `arrayFilter(name -> NOT match(name,
    '^(_temporary_and_external_tables\\\\.|system\\\\.one$)|\\\\.\`\\\\.(inner|tmp)'), tables)`;
const mostExpensive = {
  time: "sumIf(query_duration_ms, ",
  rows: "sumIf(read_rows, ",
  bytes: "sumIf(read_bytes, ",
  memory: "maxIf(memory_usage, ",
};
const untaggedLines = (
  period: number,
  by: Order,
  where: string,
  onCluster: boolean,
) => {
  const now = isCurrent(period);
  return `FROM (
  SELECT concat(toString(normalized_query_hash), ' ',
    ifNull(toString(anyIf(query_kind, query_kind NOT IN ('', 'None'))), ''), ' ',
    arrayStringConcat([
    ${measures(period)
      .map((value) => `toString(ifNull(${value}, 0))`)
      .join(",\n    ")}
  ], ' '), ' ', ifNull(toJSONString(arraySort(groupUniqArrayArray(${mostTables})(${listed}))), '[]')) AS line
  FROM system.query_log
  WHERE ${where} AND ${tag} = ''
  GROUP BY normalized_query_hash${
    // One that only ran in the period before can have run in this one on
    // another server.
    onCluster ? "" : `\n  HAVING countIf(${now}) > 0`
  }
  ORDER BY ${mostExpensive[by]}${now}) DESC, normalized_query_hash
  LIMIT ${mostUntagged + 1}
)`;
};
function parseUntagged(line: string): Untagged {
  const [hash, kind, ...rest] = line.split(" ");
  // The tables come last, because a name can have spaces.
  const values = rest.slice(0, 14);
  return {
    ...parseUsage([hash, ...values].join(" ")),
    kind: kind || null,
    tables: (JSON.parse(rest.slice(14).join(" ")) as string[]).map((name) =>
      name.replace(/^_table_function\.(.*)$/s, "$1()"),
    ),
  };
}

const setting = (name: string) => `toString(getSetting('${name}'))`;
const isSet = (name: string) => `toFloat64(getSetting('${name}')) > 0`;
const isWithin = (name: string, most: number) =>
  `toFloat64(getSetting('${name}')) > 0 AND toFloat64(getSetting('${name}')) <= ${most}`;

const loggingSettings = [
  "log_queries",
  "log_queries_probability",
  "log_queries_min_query_duration_ms",
  "log_queries_min_type",
];
// Those that the account has set, also when they have their default value.
const setForLogging = `(SELECT arrayStringConcat(groupArrayIf(name, changed), ' ')
  FROM system.settings WHERE name IN (${loggingSettings.map((name) => `'${name}'`).join(", ")}))`;
const logging = `${setting("log_queries")} IN ('1', 'true') ? '1' : '0' AS logQueries,
  ${setting("log_queries_probability")} AS logProbability,
  toString(toFloat64(getSetting('log_queries_min_query_duration_ms'))) AS logMinMs,
  ${setting("log_queries_min_type")} AS logMinType`;
const logSample = `ifNull(countIf(changed), 0) = 2 ? '1' : '0'`;
const fromLogSample = `FROM system.settings
    WHERE name IN ('log_queries', 'log_queries_probability')`;

/** Adds up what the servers of a cluster logged for the same hash. */
export function merge(all: Usage[]): Usage[] {
  const merged = new Map<string, Usage>();
  for (const u of all) {
    const sum = merged.get(u.hash);
    if (!sum) {
      merged.set(u.hash, u);
      continue;
    }
    const both = (a: Previous, b: Previous): Previous => ({
      runs: a.runs + b.runs,
      totalMs: a.totalMs + b.totalMs,
      readRows: a.readRows + b.readRows,
      readBytes: a.readBytes + b.readBytes,
      peakMemory: Math.max(a.peakMemory, b.peakMemory),
    });
    merged.set(u.hash, {
      hash: u.hash,
      ...both(sum, u),
      failed: sum.failed + u.failed,
      refused: sum.refused + u.refused,
      p95Ms: Math.max(sum.p95Ms, u.p95Ms),
      servers: sum.servers + u.servers,
      first: Math.min(sum.first, u.first),
      previous: both(sum.previous, u.previous),
    });
  }
  return [...merged.values()];
}

const quote = (text: string) =>
  "'" + text.replace(/[\\']/g, (character) => "\\" + character) + "'";

/** A value that takes a read of a table. */
type Part = { name: string; value: string; from: string };
// Scalar subqueries on one server. On a cluster, ClickHouse 26.4 to 26.7
// evaluates those on the first server and uses the values for the others. With
// hostName() in them, that still happens without the new analyzer. Joins do
// not, but they have limits of their own, which an account can set.
//
// LEFT, because a setting can make an aggregate return no row. ALL, because a
// setting can take the default away. UNION ALL would not keep to the account's
// max_bytes_to_read.
const combine = (parts: Part[], onCluster: boolean) =>
  onCluster
    ? {
        select: `${parts.map(({ name }) => name).join(", ")},
  arrayStringConcat(arrayDistinct(arrayFilter(reader -> reader != '', [answered, ${parts
    .map(({ name }) => `ifNull(reader_${name}, '')`)
    .join(", ")}])), '\\n') AS readers`,
        from: `
FROM (SELECT 1 AS one, ${identity} AS answered) AS server
${parts
  .map(
    ({ name, value, from }) =>
      `ALL LEFT JOIN (SELECT 1 AS one_${name}, ${value} AS ${name}, ${identity} AS reader_${name}
  ${from}) AS joined_${name} ON one = one_${name}`,
  )
  .join("\n")}`,
      }
    : {
        select: parts
          .map(
            ({ name, value, from }) => `(SELECT ${value} ${from}) AS ${name}`,
          )
          .join(",\n  "),
        from: "",
      };
const allLines = `arrayStringConcat(groupArray(line), '\\n')`;

// One statement, because a load balancer can send two to different servers.
// Everything is text, because settings of the account change how JSON shows
// numbers and tuples. event_date is the partition and sorting key, so older
// days are not read. It is in the time zone of the server, not of the account.
const statement = (
  period: number,
  compare: boolean,
  database?: string,
  untaggedBy?: Order,
) => {
  const window = compare ? 2 * period : period;
  // On a cluster, ClickHouse 26.12 does not accept serverTimezone() here. A day
  // less than in UTC is never too late.
  const day =
    database === undefined
      ? `toDate(now() - INTERVAL ${window} SECOND, serverTimezone())`
      : `toDate(now() - INTERVAL ${window} SECOND, 'UTC') - 1`;
  const where = `event_date >= ${day}
    AND event_time >= now() - INTERVAL ${window} SECOND
    AND type != 'QueryStart' AND is_initial_query
    AND current_database = ${database === undefined ? "currentDatabase()" : quote(database)}`;
  const onCluster = database !== undefined;
  const { select, from } = combine(
    [
      {
        name: "older",
        value: `min(event_date) > toDate(0) AND min(event_date) < ${day} ? '1' : '0'`,
        from: "FROM system.query_log",
      },
      {
        name: "start",
        value: "toString(toUnixTimestamp(min(event_time)))",
        from: `FROM system.query_log WHERE event_date >= ${day}`,
      },
      { name: "logSample", value: logSample, from: fromLogSample },
      {
        name: "lines",
        value: allLines,
        from: `FROM (
  SELECT concat(${tag} AS hash, ' ', arrayStringConcat([
    ${measures(period)
      .map((value) => `toString(ifNull(${value}, 0))`)
      .join(",\n    ")}
  ], ' ')) AS line
  FROM system.query_log
  WHERE ${where}
  GROUP BY hash)`,
      },
      ...(untaggedBy
        ? [
            {
              name: "untagged",
              value: allLines,
              from: untaggedLines(period, untaggedBy, where, onCluster),
            },
          ]
        : []),
    ],
    onCluster,
  );
  return `SELECT
  hostName() AS name, ${
    database === undefined ? "currentDatabase() AS database, " : ""
  }toString(serverUUID()) AS id, version() AS version,
  toString(toUnixTimestamp(now())) AS now,
  ${select},${untaggedBy ? "" : "\n  '' AS untagged,"}
  ${logging},
  (${isSet("max_execution_time")} AND ${setting("timeout_overflow_mode")} != 'throw')
    OR ((${isSet("max_rows_to_read")} OR ${isSet("max_bytes_to_read")})
      AND ${setting("read_overflow_mode")} != 'throw')
    OR ((${isSet("max_rows_to_read_leaf")} OR ${isSet("max_bytes_to_read_leaf")})
      AND ${setting("read_overflow_mode_leaf")} != 'throw')
    OR (${isSet("max_rows_to_group_by")} AND ${setting("group_by_overflow_mode")} != 'throw')${
      // Nothing else is sorted.
      untaggedBy
        ? `
    OR ((${isSet("max_rows_to_sort")} OR ${isSet("max_bytes_to_sort")})
      AND ${setting("sort_overflow_mode")} != 'throw')`
        : ""
    }
    ? '1' : '0' AS mayStopEarly,
  ${isWithin("max_execution_time", seconds)} ? '1' : '0' AS timeLimit,
  ${isWithin("max_memory_usage", memory)} ? '1' : '0' AS memoryLimit,
  ${isWithin("max_threads", threads)} ? '1' : '0' AS threadLimit${from}`;
};
// The columns of the statement on each server of a cluster.
const fields = [
  "name",
  "id",
  "version",
  "now",
  "older",
  "start",
  "logSample",
  "lines",
  "untagged",
  "readers",
  "logQueries",
  "logProbability",
  "logMinMs",
  "logMinType",
  "mayStopEarly",
  "timeLimit",
  "memoryLimit",
  "threadLimit",
] as const;
// A view, because reading the table itself through a cluster takes access to
// all of its columns, also the ones with SQL text. Each server adds up its own.
// All servers end up in one row, because an account can be limited to that. It
// also keeps ClickHouse from sending the first servers before another one
// fails, which would cut the response off without an error code. The subquery
// keeps settings from making each server put its own row together.
//
// ClickHouse sends the settings of this account on the server that answers to
// the others, where they replace the account's own. The reset prevents that.
const onCluster = (cluster: string, view: string, reset: string) =>
  `SELECT arrayStringConcat(groupArray(server), '\\n') AS servers,
  toString(getSetting('skip_unavailable_shards')) IN ('1', 'true') ? '1' : '0' AS skips,
  ${identity} AS reader, ifNull(${setForLogging}, '') AS sent
FROM (SELECT toJSONString(map(
    ${fields.map((name) => `'${name}', ifNull(toString(${name}), '')`).join(",\n    ")}
  )) AS server
  FROM clusterAllReplicas(${quote(cluster)}, view(${view})))${reset}`;
const identity = "concat(hostName(), ' ', toString(serverUUID()))";

// A setting can make lines null instead of empty when nothing is logged.
type Row = Record<
  | Exclude<keyof Server, "maySample">
  | "logProbability"
  | "logSample"
  | "older"
  | "start"
  | "timeLimit"
  | "memoryLimit"
  | "threadLimit",
  string
> & {
  lines: string | null;
  untagged: string | null;
  /** Only without a cluster. */
  database?: string;
  id: string;
  /** Every server that computed a part of this row. Only with a cluster. */
  readers?: string;
};
/** The server that answered before the cluster was read. */
type Reader = Pick<
  Row,
  "logQueries" | "logProbability" | "logSample" | "logMinMs" | "logMinType"
> & { database: string; reader: string; sent: string | null };

function untagged(rows: Row[]) {
  const lists = rows.map((row) =>
    row.untagged ? row.untagged.split("\n").map(parseUntagged) : [],
  );
  const known = new Map<string, { kind: string | null; tables: Set<string> }>();
  for (const { hash, kind, tables } of lists.flat()) {
    const found = known.get(hash) ?? { kind, tables: new Set() };
    found.kind ??= kind;
    for (const table of tables) found.tables.add(table);
    known.set(hash, found);
  }
  return {
    queries: merge(lists.flat())
      .filter((u) => u.runs > 0)
      .map((u): Untagged => {
        const { kind, tables } = known.get(u.hash)!;
        return { ...u, kind, tables: [...tables].sort() };
      }),
    cut: lists.some((list) => list.length > mostUntagged),
  };
}

const identify = (row: Row) => row.name + " " + row.id;
// ClickHouse 26.4 to 26.7 can use what one server computed for the others.
const isMixed = (row: Row) => row.readers !== identify(row);

export const readLog = Effect.fn("Insights.readLog")(function* (
  period: number,
  cluster?: string,
  /** Lists the untagged queries too, the most expensive first. */
  untaggedBy?: Order,
) {
  const read = yield* reader;
  const all: Settings = cluster === undefined ? wanted : wantedOnCluster;
  let settings = all;
  const query = Effect.fnUntraced(function* (first?: Reader, reset = "") {
    const database = first?.database;
    let compared = true;
    let abandoned = false;
    let unanswered = false;
    let skips = false;
    let settingsHidden = false;
    const once = Effect.suspend(() => {
      const sql = statement(period, compared, database, untaggedBy);
      if (cluster === undefined)
        return read(sql, settings).pipe(Effect.map((rows) => rows as [Row]));
      // A reset is a change of settings, which readonly=1 does not accept.
      const sent =
        reset && settings["readonly"]
          ? { ...settings, readonly: "2" }
          : settings;
      return read(onCluster(cluster, sql, reset), sent).pipe(
        Effect.map((rows) => {
          const [row] = rows as [
            {
              servers: string | null;
              skips: string;
              reader: string;
              sent: string;
            },
          ];
          skips = row.skips === "1";
          const servers = (row.servers || "")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Row);
          // Behind a load balancer, another server can have answered before.
          settingsHidden =
            servers.some((server) => identify(server) !== row.reader) &&
            (row.sent !== "" || (reset !== "" && first!.reader !== row.reader));
          if (!reset) return servers;
          const {
            logQueries,
            logProbability,
            logSample,
            logMinMs,
            logMinType,
          } = first!;
          return servers.map((server) =>
            identify(server) === first!.reader
              ? {
                  ...server,
                  logQueries,
                  logProbability,
                  logSample,
                  logMinMs,
                  logMinType,
                }
              : server,
          );
        }),
      );
    });
    // The other servers of a cluster are worth more than no answer.
    const attempt = once.pipe(
      Effect.catchIf(
        (error) =>
          isUnavailable(error.cause) &&
          settings["skip_unavailable_shards"] === 0,
        () => {
          unanswered = true;
          settings = { ...settings, skip_unavailable_shards: 1 };
          return once;
        },
      ),
    );
    const refused = (error: { cause: unknown }) => refusesSettings(error.cause);
    const tooMuch = (error: { cause: unknown }) =>
      overLimit.includes(code(error.cause)) || timedOut(error.cause);
    const found = yield* attempt.pipe(
      Effect.catchIf(refused, () =>
        read(describeSettings(all), {}).pipe(
          Effect.map((rows) => {
            const [{ lines }] = rows as [{ lines: string }];
            return fit(lines.split("\n").map(parseConstraint), all);
          }),
          // The log can still be readable with the account's own settings.
          Effect.catch(() => Effect.succeed<Settings>({})),
          Effect.flatMap((accepted) => {
            settings = accepted;
            return attempt;
          }),
        ),
      ),
      Effect.catchIf(refused, () => {
        settings = {};
        reset = "";
        return attempt;
      }),
      // This period alone is worth more than no answer.
      Effect.catchIf(tooMuch, (error) => {
        abandoned = timedOut(error.cause) && !hasTimeLimit(settings);
        compared = false;
        return attempt;
      }),
    );
    if (cluster !== undefined && found.some(isMixed))
      return yield* Effect.fail(
        new LogError(
          `ClickHouse returned numbers of one server of cluster ${cluster} for another one, so none are shown. Run the command without --cluster to read one server.`,
        ),
      );
    if (!found.length)
      return yield* Effect.fail(
        new LogError(`No server of cluster ${cluster} answered.`),
      );
    // A cluster can list a server twice, under two addresses.
    const rows = [
      ...new Map(found.map((row) => [identify(row), row])).values(),
    ];
    const every = (name: "timeLimit" | "memoryLimit" | "threadLimit") =>
      rows.every((row) => row[name] === "1");
    return {
      database: database ?? rows[0]!.database!,
      cluster,
      incomplete: unanswered ? "did not answer" : skips ? "unknown" : false,
      settingsHidden,
      servers: rows.map((row) => ({
        name: row.name,
        version: row.version,
        now: Number(row.now),
        logStart: row.older === "1" ? 0 : Number(row.start) || Number(row.now),
        logQueries: row.logQueries === "1",
        // ClickHouse decides whether to log a query before it runs. It then
        // sets log_queries to the outcome and the probability to 1. An account
        // that has both set explicitly looks the same.
        maySample:
          Number(row.logProbability) < 1
            ? row.logQueries === "1"
            : row.logSample === "1",
        logMinMs: Number(row.logMinMs),
        logMinType: row.logMinType,
        mayStopEarly: row.mayStopEarly === "1",
      })),
      compared,
      abandoned,
      serverId: identify(rows[0]!),
      limits: {
        time: every("timeLimit"),
        memory: every("memoryLimit"),
        threads: every("threadLimit"),
      },
      usage: merge(
        rows.flatMap((row) =>
          row.lines ? row.lines.split("\n").map(parseUsage) : [],
        ),
      ),
      ...(untaggedBy && { untagged: untagged(rows) }),
    } satisfies Log;
  });
  const needed = {
    columns: [...columns, ...untaggedColumns],
    remote: cluster !== undefined,
  };
  // Asks for each column, without reading anything. An account can see a column
  // in system.columns that it cannot read.
  const findMissing = Effect.gen(function* () {
    const denied = (sql: string) =>
      read(sql, {}).pipe(
        Effect.as(false),
        Effect.catchIf(
          (error) => code(error.cause) === "497",
          () => Effect.succeed(true),
        ),
      );
    const everywhere = (name: string, view: string) =>
      `SELECT ${name} FROM clusterAllReplicas(${quote(cluster!)}, view(${view}))`;
    const remote =
      cluster !== undefined &&
      (yield* denied(everywhere("one", "SELECT 1 AS one")));
    const missing: string[] = [];
    for (const name of needed.columns) {
      const none = `SELECT ${name} FROM system.query_log WHERE 0`;
      // Without access to the others, only this server can tell.
      if (
        yield* denied(
          cluster === undefined || remote ? none : everywhere(name, none),
        )
      )
        missing.push(name);
    }
    return missing.length || remote ? { columns: missing, remote } : needed;
  }).pipe(Effect.catch(() => Effect.succeed(needed)));
  const explained = Effect.catch((error: LogError | { cause: unknown }) =>
    Effect.gen(function* () {
      if (error instanceof LogError) return yield* Effect.fail(error);
      const missing =
        untaggedBy && code(error.cause) === "497"
          ? yield* findMissing
          : undefined;
      return yield* Effect.fail(
        new LogError(
          explainFailure(error.cause, hasTimeLimit(settings), cluster, missing),
        ),
      );
    }),
  );
  if (cluster === undefined) return yield* query().pipe(explained);
  // The other servers have a current database and settings of their own.
  const [first] = (yield* read(
    `SELECT currentDatabase() AS database, ${identity} AS reader,
  ${setForLogging} AS sent, ${logging},
  (SELECT ${logSample} ${fromLogSample}) AS logSample`,
    {},
  ).pipe(
    // Nothing of the cluster was used yet.
    Effect.mapError((error) => new LogError(explainFailure(error.cause, true))),
  )) as [Reader];
  const sent = loggingSettings.filter((name) =>
    (first.sent ?? "").split(" ").includes(name),
  );
  const reset = sent.length
    ? "\nSETTINGS " + sent.map((name) => name + " = DEFAULT").join(", ")
    : "";
  // An account can refuse this. Then it must not cost us the limits.
  const accepted =
    reset !== "" &&
    (yield* read("SELECT 1 AS one" + reset, {}).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    ));
  return yield* query(first, accepted ? reset : "").pipe(explained);
});
