import type { History } from "./history.ts";
import type { Benchmark, Suggestion } from "./suggest.ts";
import {
  type Cost,
  type Log,
  mostTables,
  mostUntagged,
  type Previous,
  type Server,
  type Usage,
} from "./log.ts";

export const orders = {
  time: (u: Previous) => u.totalMs,
  rows: (u: Previous) => u.readRows,
  bytes: (u: Previous) => u.readBytes,
  memory: (u: Previous) => u.peakMemory,
};
export type Order = keyof typeof orders;
export const isOrder = (value: string): value is Order =>
  Object.hasOwn(orders, value);

/** Seconds in a period such as 7d or 12h, from one hour to a year. */
export function period(text: string) {
  const match = /^(\d{1,4})([hd])$/.exec(text);
  if (!match) return undefined;
  const value = Number(match[1]) * (match[2] === "d" ? 86400 : 3600);
  return value >= 3600 && value <= 366 * 86400 ? value : undefined;
}

export type Version = Cost & {
  hash: string;
  /**
   * Whether a file in the working tree has exactly this text. If a file was
   * named, that one.
   */
  current: boolean;
  /** With runs on several servers, the highest p95 of one of them. */
  p95Ms: number;
  /** How many servers it ran on in this period. */
  servers: number;
  previous: Previous | null;
  /** Its first run in the part of the log that was read. */
  firstSeen: string;
};
export type Query = Cost & {
  /** Every file that these versions can belong to. */
  files: string[];
  /** The files that no longer exist. */
  deleted: string[];
  /**
   * The highest p95 of a version on one server, which is at least the p95 of
   * all runs.
   */
  p95MsUpperBound: number;
  previous: Previous | null;
  /** Change of the cost for each run, or of peak memory. 0.1 is 10% more. */
  change: number | null;
  /** When a new version of the file first ran. */
  newVersionSince: string | null;
  versions: Version[];
};
export type UntaggedQuery = Cost & {
  /** The normalized_query_hash, as text because it is above 2^53. */
  hash: string;
  kind: string | null;
  tables: string[];
  p95Ms: number;
  servers: number;
  previous: Previous | null;
  change: number | null;
};
export type Insights = {
  version: 1;
  host: string;
  database: string;
  cluster: string | null;
  /** The servers whose logs were read. */
  servers: { name: string; version: string }[];
  /** Whether every server of the cluster is known to be among them. */
  complete: boolean;
  since: string;
  by: Order;
  /** Whether at most 20 seconds, 1 GB and two threads were allowed. */
  limits: Log["limits"];
  /** Whether the log could be compared with the period before. */
  compared: boolean;
  queries: Query[];
  /** Queries that --limit left out. */
  omitted: number;
  /** Null when there were none. */
  untagged:
    | (Cost & {
        p95Ms: number;
        /** Only with --untagged. */
        queries?: UntaggedQuery[];
        omitted?: number;
      })
    | null;
  /** Files of this project that the log has no runs for. */
  unused: string[];
  notes: string[];
  /** Only with --suggest. */
  suggestion?: Suggestion;
};

const minRuns = 20;
export const number = (value: number) => value.toLocaleString("en-US");
const plural = (n: number, one: string, many = one + "s") =>
  number(n) + " " + (n === 1 ? one : many);
export const percent = (part: number, whole: number) => {
  // Rounded first, because 0.29 * 100 is just under 29.
  const value = whole ? (part / whole) * 100 : 0;
  return value > 0 && value < 1
    ? "under 1%"
    : Math.floor(Number(value.toFixed(6))) + "%";
};
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const minute = (time: string) => time.slice(0, 16).replace("T", " ") + " UTC";

const cost = (u: Cost): Cost => ({
  runs: u.runs,
  failed: u.failed,
  refused: u.refused,
  totalMs: u.totalMs,
  readRows: u.readRows,
  readBytes: u.readBytes,
  peakMemory: u.peakMemory,
});
const addPrevious = (all: Previous[]): Previous => ({
  runs: all.reduce((sum, u) => sum + u.runs, 0),
  totalMs: all.reduce((sum, u) => sum + u.totalMs, 0),
  readRows: all.reduce((sum, u) => sum + u.readRows, 0),
  readBytes: all.reduce((sum, u) => sum + u.readBytes, 0),
  peakMemory: all.reduce((most, u) => Math.max(most, u.peakMemory), 0),
});
const add = (all: Cost[]): Cost => ({
  ...addPrevious(all),
  failed: all.reduce((sum, u) => sum + u.failed, 0),
  refused: all.reduce((sum, u) => sum + u.refused, 0),
});

function change(by: Order, now: Previous, before: Previous) {
  if (now.runs < minRuns || before.runs < minRuns) return null;
  const each = (u: Previous) => orders[by](u) / (by === "memory" ? 1 : u.runs);
  if (each(before) === 0) return each(now) === 0 ? 0 : null;
  return each(now) / each(before) - 1;
}
/** Whether the cost changed by less than 10%. Exact, so before any rounding. */
function same(by: Order, now: Previous, before: Previous) {
  // Both costs, times the runs of both periods.
  const scaled = (u: Previous, other: Previous) =>
    BigInt(orders[by](u)) * BigInt(by === "memory" ? 1 : other.runs);
  const a = scaled(now, before);
  const b = scaled(before, now);
  return a === b || (10n * a < 11n * b && 10n * a > 9n * b);
}

/** The servers as one, with the least that any of their logs can show. */
const weakest = (servers: Server[]) => ({
  // Clocks differ, and the earliest asks the most of every log.
  now: Math.min(...servers.map((s) => s.now)),
  // The log has whole seconds, so one clock can only fail to order the same
  // second. Those of several servers differ, also by more than `now` shows.
  slack:
    servers.length > 1
      ? 60 +
        Math.max(...servers.map((s) => s.now)) -
        Math.min(...servers.map((s) => s.now))
      : 0,
  logStart: Math.max(...servers.map((s) => s.logStart)),
  logQueries: servers.every((s) => s.logQueries),
  // With a sample, it is off for some queries at random, maybe for this one.
  off: servers.some((s) => !s.logQueries && !s.maySample),
  maySample: servers.some((s) => s.maySample),
  logMinMs: Math.max(...servers.map((s) => s.logMinMs)),
  onlyFailed: servers.some((s) => s.logMinType.startsWith("EXCEPTION")),
  mayStopEarly: servers.some((s) => s.mayStopEarly),
});
type Weakest = ReturnType<typeof weakest>;

/**
 * The versions of a file that are newer in Git than all that ran before. One
 * that Git has both before and after another is not known to be newer.
 */
function newer(
  file: string,
  versions: Iterable<Usage>,
  /** Seconds within which the log cannot tell which of two came first. */
  slack: number,
  past?: History,
) {
  const place = (u: Usage) => past?.versions.get(u.hash)?.places.get(file);
  const latest = (u: Usage) => place(u)?.last ?? Infinity;
  const sorted = [...versions].sort((a, b) => a.first - b.first);
  const found = new Set<Usage>();
  // The two newest so far, to compare each version with the others.
  let newest = -Infinity;
  let second = -Infinity;
  let i = 0;
  for (const u of sorted) {
    for (; i < sorted.length && sorted[i]!.first <= u.first + slack; i++) {
      const order = latest(sorted[i]!);
      second = Math.max(second, Math.min(newest, order));
      newest = Math.max(newest, order);
    }
    const others = latest(u) === newest ? second : newest;
    if (others < (place(u)?.first ?? -Infinity)) found.add(u);
  }
  return found;
}

/**
 * When a version of a file first ran in production. Undefined unless the log
 * shows that it did not run before, and Git that it is not an earlier version
 * that came back, which takes the whole history.
 */
function newVersion(
  { files, versions }: { files: string[]; versions: Usage[] },
  newerIn: (file: string) => ReadonlySet<Usage>,
  { compared, incomplete, settingsHidden, cluster }: Log,
  server: Weakest,
  seconds: number,
  past: History | undefined,
) {
  const start = server.now - seconds;
  if (
    // It can have run in the period before, which was not read.
    !compared ||
    // Or on a server that is missing.
    incomplete ||
    settingsHidden ||
    (cluster !== undefined && !server.logQueries) ||
    server.logStart > start ||
    // It can have run earlier on the server with the shortest log.
    (cluster !== undefined && server.logStart > start - seconds) ||
    past?.missing ||
    // Earlier runs can be missing from what was read.
    server.mayStopEarly ||
    server.maySample ||
    server.logMinMs > 0 ||
    server.onlyFailed
  )
    return undefined;
  const readFrom = Math.max(server.logStart, start - seconds);
  const oldest = versions.reduce(
    (least, u) => Math.min(least, u.first),
    Infinity,
  );
  const newest = [...versions]
    .sort((a, b) => b.first - a.first)
    .find((u) => {
      // It ran in the period before, by the clock of its own server.
      if (u.previous.runs) return false;
      // A version that ran all along shows up soon after the log starts.
      if (u.first < start || u.first - readFrom < seconds / 10) return false;
      return (
        oldest + server.slack < u.first &&
        files.every((file) => newerIn(file).has(u))
      );
    });
  return newest?.first;
}

export function summarize(
  log: Log,
  /** The files with each text in the working tree. */
  files: ReadonlyMap<string, string[]>,
  options: {
    host: string;
    since: string;
    seconds: number;
    by: Order;
    limit: number;
    /** Show only the queries of these files. */
    only?: string[] | undefined;
  },
  past?: History,
): Insights {
  const { limits, usage, cluster, incomplete, settingsHidden } = log;
  const server = weakest(log.servers);
  const { host, since, seconds, by, limit, only } = options;
  const order = orders[by];
  const start = server.now - seconds;
  const oneServer = cluster === undefined;
  // Servers that log different parts cannot be added up into one cost.
  const uneven =
    !oneServer &&
    (!server.logQueries ||
      server.maySample ||
      server.logMinMs > 0 ||
      server.onlyFailed);
  // The cost of a run is the same in a sample, but it can miss the one run that
  // needed the most memory.
  const missesPeak = server.maySample && by === "memory";
  const compared =
    log.compared &&
    !incomplete &&
    !uneven &&
    !settingsHidden &&
    !missesPeak &&
    !server.mayStopEarly &&
    server.logStart <= start - seconds;

  // Versions belong together when they can belong to exactly the same files.
  const groups = new Map<string, { files: string[]; versions: Usage[] }>();
  for (const u of usage) {
    if (!u.hash) continue;
    const names = [
      ...new Set([
        ...(files.get(u.hash) ?? []),
        ...(past?.versions.get(u.hash)?.files ?? []),
      ]),
    ].sort();
    const key = names.length ? names.join("\0") : u.hash;
    const group = groups.get(key);
    if (group) group.versions.push(u);
    else groups.set(key, { files: names, versions: [u] });
  }
  const byFile = new Map<string, Set<Usage>>();
  for (const group of groups.values())
    for (const name of group.files) {
      const versions = byFile.get(name) ?? new Set();
      for (const u of group.versions) versions.add(u);
      byFile.set(name, versions);
    }
  const newerVersions = new Map<string, Set<Usage>>();
  const newerIn = (file: string) => {
    const known =
      newerVersions.get(file) ??
      newer(file, byFile.get(file) ?? [], server.slack, past);
    newerVersions.set(file, known);
    return known;
  };
  const existing = new Set([...files.values()].flat());
  const wanted = only && new Set(only);
  const all = [...groups.values()]
    .map(({ files: names, versions }): Query => {
      const total = add(versions);
      const previous = addPrevious(versions.map((u) => u.previous));
      const since = newVersion(
        { files: names, versions },
        newerIn,
        log,
        server,
        seconds,
        past,
      );
      return {
        files: names,
        deleted: names.filter((name) => !existing.has(name)),
        ...total,
        p95MsUpperBound: versions.reduce(
          (most, u) => Math.max(most, u.p95Ms),
          0,
        ),
        previous: compared ? previous : null,
        change: compared ? change(by, total, previous) : null,
        newVersionSince: since === undefined ? null : iso(since),
        versions: versions
          .sort((a, b) => b.first - a.first || (a.hash < b.hash ? -1 : 1))
          .map((u) => ({
            hash: u.hash,
            current: (files.get(u.hash) ?? []).some(
              (name) => !wanted || wanted.has(name),
            ),
            ...cost(u),
            p95Ms: u.p95Ms,
            servers: u.servers,
            previous: compared ? u.previous : null,
            firstSeen: iso(u.first),
          })),
      };
    })
    // Without a run in this period there is nothing to rank.
    .filter((q) => q.runs > 0)
    .sort(
      (a, b) =>
        order(b) - order(a) ||
        (a.versions[0]!.hash < b.versions[0]!.hash ? -1 : 1),
    );
  const mine = wanted
    ? all.filter((q) => q.files.some((name) => wanted.has(name)))
    : all;
  const shown = only === undefined ? mine.slice(0, limit) : mine;
  const other = usage.find((u) => !u.hash && u.runs > 0);
  // A server can have left out its part of a query, so the costs of one run do
  // not compare.
  const whole = compared && (oneServer || !log.untagged?.cut);
  const others = log.untagged?.queries
    .map((u): UntaggedQuery => ({
      hash: u.hash,
      kind: u.kind,
      tables: u.tables,
      ...cost(u),
      p95Ms: u.p95Ms,
      servers: u.servers,
      previous: whole ? u.previous : null,
      change: whole ? change(by, u, u.previous) : null,
    }))
    .sort((a, b) => order(b) - order(a) || (a.hash < b.hash ? -1 : 1));

  const notes: string[] = [];
  const logs = oneServer ? "The server logs" : "A server of this cluster logs";
  if (incomplete)
    notes.push(
      incomplete === "unknown"
        ? "This account's settings leave out servers of the cluster that do not answer, without saying so. Queries can be missing here and the totals can be too low."
        : `At least one server of cluster ${cluster} did not answer. Its queries are missing, so the totals can be too low.`,
    );
  if (!all.length && !other)
    notes.push(
      "The log has no queries for this database in this period. Check that CLICKBOX_URL names the database your application connects to, or try a longer --since.",
    );
  else if (!all.length)
    notes.push(
      "Clickbox finds a file's queries by a tag that your application sends with them. To start tagging, update clickbox and clickbox-cli to 0.8.0 or later in your application, rebuild its bundle if it has one, and deploy it. Queries that ran before that stay unmatched, and so do queries without a SQL import.",
    );

  // Whatever makes the numbers lower than what the application really did.
  if (server.off)
    notes.push(
      `Query logging is off for this account${oneServer ? "" : " on a server of this cluster"}. If it is off for your application too, its queries are missing here.`,
    );
  if (server.maySample)
    notes.push(
      `${oneServer ? "The server" : "A server of this cluster"} may log only a sample of this account's queries. If your application has the same setting, the totals are too low.`,
    );
  if (settingsHidden)
    notes.push(
      "The logging settings of this account on the server that answered hide those on the other servers. If another server logs fewer queries, the totals are too low.",
    );
  if (server.logMinMs > 0)
    notes.push(
      `${logs} only this account's queries that take at least ${number(server.logMinMs)} ms. If your application has the same setting, the totals are too low.`,
    );
  if (server.onlyFailed)
    notes.push(
      logs +
        " only this account's failed queries. If your application has the same setting, its successful ones are missing here.",
    );
  if (server.logStart > start)
    notes.push(
      `The ${oneServer ? "log of this server" : "shortest log of these servers"} starts at ${minute(iso(server.logStart))}. Queries that ran before that are missing, so the totals can be too low.`,
    );
  if (log.untagged?.cut)
    notes.push(
      `${oneServer ? "The log has" : "A server of this cluster has"} more than ${number(mostUntagged)} different untagged queries. Only the most expensive ones were read${oneServer ? "" : " from it, so the others can be missing here or have totals that are too low, and they are not compared"}.`,
    );
  if (server.mayStopEarly)
    notes.push(
      "This account's settings let ClickHouse stop early and return part of the log, so queries can be missing here and the totals can be too low.",
    );
  if (!compared)
    notes.push(
      `There is no comparison with the previous ${since}, because ` +
        (!log.compared
          ? "reading both periods needed more time, memory or rows than allowed." +
            (log.abandoned
              ? " That query may still be running, because this account does not accept a time limit."
              : "")
          : incomplete
            ? "a server can be missing."
            : server.mayStopEarly
              ? "part of the log can be missing."
              : uneven || settingsHidden
                ? "a server of this cluster may not log every query."
                : missesPeak
                  ? "a sample can miss the run with the highest peak."
                  : `${oneServer ? "the log" : "the shortest log of these servers"} starts at ${minute(iso(server.logStart))}.`),
    );
  const missing = Object.entries(limits).flatMap(([name, applied]) =>
    applied ? [] : [name],
  );
  if (missing.length)
    notes.push(
      `This account does not accept all of Clickbox's limits. The log was read without a limit of ours on: ${missing.join(", ")}.`,
    );
  const unknown = all.filter((q) => !q.files.length).length;
  // One of them can be a version of the file that was named.
  if (unknown)
    notes.push(
      `${plural(unknown, "query is", "queries are")} not in your checkout's history. Pull, or check out the branch that you deploy from.` +
        (past?.missing
          ? ` Older versions can be missing here, because ${past.missing}.`
          : ""),
    );
  else if (past?.missing)
    notes.push(`Older versions can be missing here, because ${past.missing}.`);
  const names = log.servers
    .map((s) => `${s.name} (ClickHouse ${s.version})`)
    .sort();
  notes.push(
    oneServer
      ? `Read from one server, ${names[0]}. Each server keeps its own log, so queries that ran on others are not included.`
      : `Read from ${plural(names.length, "server")} of cluster ${cluster}: ${names.slice(0, 10).join(", ")}${names.length > 10 ? ` and ${number(names.length - 10)} more` : ""}.`,
  );
  const seen = new Set(all.flatMap((q) => q.files));
  return {
    version: 1,
    host,
    database: log.database,
    cluster: cluster ?? null,
    servers: log.servers.map(({ name, version }) => ({ name, version })),
    // A result that stops early can leave out a whole server.
    complete: oneServer || (!incomplete && !server.mayStopEarly),
    since,
    by,
    limits,
    compared,
    queries: shown,
    omitted: mine.length - shown.length,
    untagged: other
      ? {
          ...cost(other),
          p95Ms: other.p95Ms,
          ...(others && {
            queries: others.slice(0, limit),
            omitted: Math.max(others.length - limit, 0),
          }),
        }
      : null,
    unused: [...existing].filter((name) => !seen.has(name)).sort(),
    notes,
  };
}

function scaled(value: number, base: number, units: readonly string[]) {
  let unit = 0;
  while (value >= base && unit < units.length - 1) {
    value /= base;
    unit++;
  }
  return (
    value.toLocaleString("en-US", {
      maximumFractionDigits: unit && value < 100 ? 1 : 0,
    }) + units[unit]
  );
}
const rows = (value: number) => scaled(value, 1000, ["", "K", "M", "B", "T"]);
const bytes = (value: number) =>
  scaled(value, 1024, [" B", " KiB", " MiB", " GiB", " TiB", " PiB"]);
export function duration(ms: number, up = false) {
  // An upper bound must not be rounded down.
  if (up) {
    const step =
      ms < 1000 ? 1 : ms < 60_000 ? 100 : ms < 3_600_000 ? 1000 : 60_000;
    ms = Math.ceil(ms / step) * step;
  }
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60_000) return (ms / 1000).toFixed(1).replace(/\.0$/, "") + " s";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60)
    return minutes + "m " + Math.floor((ms % 60_000) / 1000) + "s";
  return number(Math.floor(minutes / 60)) + "h " + (minutes % 60) + "m";
}
export function ago(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  if (hours < 1) return plural(Math.floor(seconds / 60), "minute") + " ago";
  if (hours < 48) return plural(hours, "hour") + " ago";
  return plural(Math.floor(hours / 24), "day") + " ago";
}

const labels = {
  time: "total time",
  rows: "rows read",
  bytes: "bytes read",
  memory: "peak memory",
} satisfies Record<Order, string>;

/** The first columns hold text, and are aligned to the left. */
function table(lines: string[][], left = 1) {
  const widths = lines[0]!.map((_, i) =>
    Math.max(...lines.map((line) => line[i]!.length)),
  );
  return lines.map((line) =>
    line
      .map((cell, i) =>
        i < left ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!),
      )
      .join("  ")
      .trimEnd(),
  );
}
const heads = ["Runs", "Failed", "Total", "p95", "Rows", "Read", "Peak memory"];
const cells = (u: Cost, p95: string) => [
  number(u.runs),
  number(u.failed),
  duration(u.totalMs),
  p95,
  rows(u.readRows),
  bytes(u.readBytes),
  bytes(u.peakMemory),
];
/** The highest of several is a bound for all of them together. */
const p95 = (ms: number, parts: number) =>
  parts > 1 ? "≤ " + duration(ms, true) : duration(ms);
const name = (q: Query) => {
  const deleted = new Set(q.deleted);
  return (
    q.files
      .map((file) => file + (deleted.has(file) ? " (deleted)" : ""))
      .join(", ") || `${q.versions[0]!.hash} (not in your checkout's history)`
  );
};

export const mostLines = 9999;
const more = (omitted: number, shown: number) =>
  plural(omitted, "more query", "more queries") +
  (shown < mostLines ? ". Use --limit to see more." : ".");
const shownTables = 3;
/** Those of this database without its name. */
function tableNames(tables: string[], database: string) {
  const names = tables
    .slice(0, shownTables)
    .map((table) =>
      (table.startsWith(database + ".")
        ? table.slice(database.length + 1)
        : table
      ).replace(/\p{C}/gu, "?"),
    );
  const more = tables.length - names.length;
  return (
    names.join(", ") +
    (more
      ? ` and ${tables.length < mostTables ? "" : "at least "}${number(more)} more`
      : "")
  );
}

function trend(
  q: Pick<Query, keyof Previous | "previous" | "change"> & {
    newVersionSince?: string | null;
  },
  by: Order,
  now: number,
) {
  const parts: string[] = [];
  if (q.previous && q.change !== null) {
    const value = Math.round(q.change * 100);
    parts.push(
      same(by, q, q.previous)
        ? "same"
        : (value > 0 ? "+" : "") + number(value) + "%",
    );
  } else if (q.previous)
    parts.push(
      Math.min(q.runs, q.previous.runs) < minRuns ? "too few runs" : "was 0",
    );
  if (q.newVersionSince)
    parts.push(
      `(new version ${ago(now - Date.parse(q.newVersionSince) / 1000)})`,
    );
  return parts.join(" ");
}

export function text(
  insights: Insights,
  {
    tagged,
    now,
    only,
    listUntagged,
  }: {
    tagged: number;
    now: number;
    only?: string[] | undefined;
    /** Show the untagged queries, not the files. */
    listUntagged?: boolean | undefined;
  },
): string {
  const { host, database, since, by, queries, omitted, untagged, unused } =
    insights;
  const lines = [
    `${host}, database ${database}, last ${since}` +
      (only === undefined ? `, by ${labels[by]}` : ""),
    "",
  ];
  const per =
    by === "memory" ? "peak" : `${labels[by].replace("total ", "")} per run`;
  const against = `${per[0]!.toUpperCase()}${per.slice(1)} vs previous ${since}`;
  if (untagged?.queries) {
    const trends = untagged.queries.map((q) => trend(q, by, now));
    const compare = trends.some(Boolean);
    lines.push(
      ...table(
        [
          [
            "Untagged query",
            "Kind",
            "Tables",
            ...heads,
            ...(compare ? [against] : []),
          ],
          ...untagged.queries.map((q, i) => [
            q.hash,
            q.kind ?? "",
            tableNames(q.tables, database),
            ...cells(q, p95(q.p95Ms, q.servers)),
            ...(compare ? [trends[i]!] : []),
          ]),
        ],
        3,
      ),
    );
    if (untagged.omitted)
      lines.push(more(untagged.omitted, untagged.queries.length));
    lines.push(
      "",
      `Untagged: ${plural(untagged.runs, "query", "queries")}, ${percent(untagged.totalMs, tagged + untagged.totalMs)} of the query time in this database.`,
    );
  } else if (listUntagged) {
    lines.push("No untagged queries logged for this database.");
  } else if (only !== undefined) {
    if (!queries.length) lines.push(`No runs logged for ${only.join(" or ")}.`);
    for (const q of queries) {
      if (lines.at(-1)) lines.push("");
      lines.push(name(q));
      lines.push(
        ...table([
          ["Version", "First seen", ...heads],
          ...q.versions
            .filter((v) => v.runs)
            .map((v) => [
              v.hash + (v.current ? " (current)" : ""),
              minute(v.firstSeen),
              ...cells(v, p95(v.p95Ms, v.servers)),
            ]),
        ]),
      );
      if (q.failed)
        lines.push(
          `Failed: ${number(q.refused)} before running, ${number(q.failed - q.refused)} while running.`,
        );
      const shown = trend(q, by, now);
      if (shown) lines.push(against + ": " + shown);
    }
  } else if (queries.length) {
    const trends = queries.map((q) => trend(q, by, now));
    const compare = trends.some(Boolean);
    lines.push(
      ...table([
        ["File", ...heads, ...(compare ? [against] : [])],
        ...queries.map((q, i) => [
          name(q),
          ...cells(
            q,
            p95(
              q.p95MsUpperBound,
              q.versions.reduce((sum, v) => sum + v.servers, 0),
            ),
          ),
          ...(compare ? [trends[i]!] : []),
        ]),
      ]),
    );
    if (omitted) lines.push(more(omitted, queries.length));
    lines.push("");
    if (untagged)
      lines.push(
        `Untagged: ${plural(untagged.runs, "query", "queries")}, ${percent(untagged.totalMs, tagged + untagged.totalMs)} of the query time in this database.`,
      );
    if (unused.length)
      lines.push(
        `No runs logged for ${plural(unused.length, "file")} of this project.`,
      );
  } else if (untagged)
    lines.push(
      `None of the ${plural(untagged.runs, "query", "queries")} logged for this database can be matched to a file (${duration(untagged.totalMs)} of query time).`,
    );
  if (lines.at(-1)) lines.push("");
  return [...lines, insights.notes.join("\n\n")].join("\n");
}

/** For JSON, which has no bigint and leaves out what a Map holds. */
export const parameter = (_: string, value: unknown) =>
  typeof value === "bigint"
    ? String(value)
    : value instanceof Map
      ? [...value]
      : value;
/** Values of a benchmark come from the project, and are shown as they are. */
const parameters = (values: Record<string, unknown>) =>
  Object.entries(values)
    .map(
      ([name, value]) =>
        name +
        " = " +
        // Without a value, such as undefined, this is not a string.
        String(JSON.stringify(value, parameter)).replace(/\p{C}/gu, "?"),
    )
    .join(", ");
export function suggestion({ message, trial }: Suggestion) {
  if (!trial) return "Suggestion: " + message;
  const arrow = (
    { before, after }: { before: number; after: number },
    show: (value: number) => string,
  ) => show(before) + " → " + show(after);
  const line = (b: Benchmark) => [
    b.name.replace(/\p{C}/gu, "?") + (b.own ? "" : " (another query)"),
    parameters(b.params),
    b.granules
      ? arrow({ before: b.granules.total, after: b.granules.selected }, number)
      : "index not used",
    arrow(b.rows, number),
    arrow(b.ms, duration),
    [...b.worse, ...(b.changed ? ["returns different rows"] : [])].join(", "),
  ];
  const worse = trial.benchmarks.some((b) => b.worse.length || b.changed);
  const { samples, inserts, storage, version } = trial;
  return [
    "Suggestion: " + message,
    [
      "Trial, without → with the index:",
      ...table(
        [
          ["Benchmark", "Values", "Granules", "Rows read", "Time", "Worse"],
          ...trial.benchmarks.map(line),
        ].map((cells) => (worse ? cells : cells.slice(0, -1))),
        2,
      ),
      (inserts
        ? `Inserts: ${arrow(inserts, (n) => rows(Math.round(n)))} rows a second. `
        : "") + `Storage: ${arrow(storage, bytes)}.`,
    ].join("\n"),
    `This is the result on your sample data and values, on ClickHouse ${version}: ${samples
      .map((s) => `${s.file} (${number(s.rows)} rows)`)
      .join(
        ", ",
      )}. On the server it can be better or worse, because an index depends on how the values are spread over the table and on which value a query asks for. For other values, a key or an index that the table has can already do the work.`,
  ].join("\n\n");
}
