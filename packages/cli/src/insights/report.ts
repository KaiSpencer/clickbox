import type { Log, Usage } from "./log.ts";

export const orders = {
  time: (u: Usage) => u.totalMs,
  rows: (u: Usage) => u.readRows,
  bytes: (u: Usage) => u.readBytes,
  memory: (u: Usage) => u.peakMemory,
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

type Cost = Omit<Usage, "hash" | "first">;
export type Insights = {
  version: 1;
  server: { host: string; name: string; database: string; version: string };
  since: string;
  by: Order;
  /** Whether at most 20 seconds, 1 GB and two threads were allowed. */
  limits: Log["limits"];
  queries: (Cost & { files: string[]; hash: string })[];
  /** Tagged queries that --limit left out. */
  omitted: number;
  untagged: Cost | null;
  /** Files of this project that the log has no runs for. */
  unused: string[];
  notes: string[];
};

const number = (value: number) => value.toLocaleString("en-US");
const plural = (n: number, one: string, many = one + "s") =>
  number(n) + " " + (n === 1 ? one : many);
const percent = (part: number, whole: number) => {
  // Rounded first, because 0.29 * 100 is just under 29.
  const value = whole ? (part / whole) * 100 : 0;
  return value > 0 && value < 1
    ? "under 1%"
    : Math.floor(Number(value.toFixed(6))) + "%";
};

const cost = (u: Usage): Cost => ({
  runs: u.runs,
  failed: u.failed,
  totalMs: u.totalMs,
  p95Ms: u.p95Ms,
  readRows: u.readRows,
  readBytes: u.readBytes,
  peakMemory: u.peakMemory,
});

export function summarize(
  { server, limits, usage }: Log,
  files: ReadonlyMap<string, string[]>,
  options: {
    host: string;
    since: string;
    seconds: number;
    by: Order;
    limit: number;
  },
): Insights {
  const { host, since, seconds, by, limit } = options;
  const order = orders[by];
  const tagged = usage
    .filter((u) => u.hash)
    .sort((a, b) => order(b) - order(a) || (a.hash < b.hash ? -1 : 1));
  const other = usage.find((u) => !u.hash);
  const notes: string[] = [];
  if (!usage.length)
    notes.push(
      "The log has no queries for this database in this period. Check that CLICKBOX_URL names the database your application connects to, or try a longer --since.",
    );
  else if (!tagged.length)
    notes.push(
      "Clickbox finds a file's queries by a tag that your application sends with them. To start tagging, update clickbox and clickbox-cli to 0.8.0 or later in your application, rebuild its bundle if it has one, and deploy it. Queries that ran before that stay unmatched, and so do queries without a SQL import.",
    );

  // Whatever makes the numbers lower than what the application really did.
  if (!server.logQueries)
    notes.push(
      "Query logging is off for this account. If it is off for your application too, its queries are missing here.",
    );
  if (server.logProbability < 1)
    notes.push(
      `The server logs about ${percent(server.logProbability, 1)} of this account's queries. If your application has the same setting, the totals are too low.`,
    );
  if (server.logMinMs > 0)
    notes.push(
      `The server logs only this account's queries that take at least ${number(server.logMinMs)} ms. If your application has the same setting, the totals are too low.`,
    );
  if (server.logMinType.startsWith("EXCEPTION"))
    notes.push(
      "The server logs only this account's failed queries. If your application has the same setting, its successful ones are missing here.",
    );
  // Not Math.min(...), which fails for very many arguments.
  const first = usage.reduce((min, u) => Math.min(min, u.first), Infinity);
  const gap = first - (server.now - seconds);
  if (usage.length && gap > seconds / 10)
    notes.push(
      `The first query logged in this period ran at ${new Date(first * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC. If your application ran before that, part of the log is missing, for example because the server deleted it, and the totals are too low.`,
    );
  if (server.mayStopEarly)
    notes.push(
      "This account's settings let ClickHouse stop early and return part of the log, so queries can be missing here and the totals can be too low.",
    );
  const missing = Object.entries(limits).flatMap(([name, applied]) =>
    applied ? [] : [name],
  );
  if (missing.length)
    notes.push(
      `This account does not accept all of Clickbox's limits. The log was read without a limit of ours on: ${missing.join(", ")}.`,
    );
  const unknown = tagged.filter((u) => !files.has(u.hash)).length;
  if (unknown)
    notes.push(
      `${plural(unknown, "query matches", "queries match")} no file here. The file was edited or deleted since it was deployed, or belongs to another project.`,
    );
  notes.push(
    `Read from one server, ${server.name} (ClickHouse ${server.version}). Each server keeps its own log, so queries that ran on others are not included.`,
  );
  const seen = new Set(tagged.map((u) => u.hash));
  return {
    version: 1,
    server: {
      host,
      name: server.name,
      database: server.database,
      version: server.version,
    },
    since,
    by,
    limits,
    queries: tagged.slice(0, limit).map((u) => ({
      files: files.get(u.hash) ?? [],
      hash: u.hash,
      ...cost(u),
    })),
    omitted: Math.max(0, tagged.length - limit),
    untagged: other ? cost(other) : null,
    unused: [...files].flatMap(([hash, names]) =>
      seen.has(hash) ? [] : names,
    ),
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
export function duration(ms: number) {
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60_000) return (ms / 1000).toFixed(1).replace(/\.0$/, "") + " s";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60)
    return minutes + "m " + Math.floor((ms % 60_000) / 1000) + "s";
  return number(Math.floor(minutes / 60)) + "h " + (minutes % 60) + "m";
}

const labels = {
  time: "total time",
  rows: "rows read",
  bytes: "bytes read",
  memory: "peak memory",
} satisfies Record<Order, string>;

export function text(insights: Insights, totals: { tagged: number }): string {
  const { server, since, by, queries, omitted, untagged, unused } = insights;
  const lines = [
    `${server.host}, database ${server.database}, last ${since}, by ${labels[by]}`,
    "",
  ];
  const all = totals.tagged + (untagged?.totalMs ?? 0);
  if (queries.length) {
    const table = [
      ["File", "Runs", "Failed", "Total", "p95", "Rows", "Read", "Peak memory"],
      ...queries.map((q) => [
        q.files.join(", ") || "unknown version " + q.hash,
        number(q.runs),
        number(q.failed),
        duration(q.totalMs),
        duration(q.p95Ms),
        rows(q.readRows),
        bytes(q.readBytes),
        bytes(q.peakMemory),
      ]),
    ];
    const widths = table[0]!.map((_, i) =>
      Math.max(...table.map((row) => row[i]!.length)),
    );
    for (const row of table)
      lines.push(
        row
          .map((cell, i) =>
            i ? cell.padStart(widths[i]!) : cell.padEnd(widths[i]!),
          )
          .join("  "),
      );
    if (omitted)
      lines.push(
        `${plural(omitted, "more query", "more queries")}. Use --limit to see more.`,
      );
    lines.push("");
    if (untagged)
      lines.push(
        `Untagged: ${plural(untagged.runs, "query", "queries")}, ${percent(untagged.totalMs, all)} of the query time in this database.`,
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
