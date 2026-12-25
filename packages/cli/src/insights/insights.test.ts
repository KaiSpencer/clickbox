import { it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import {
  explainFailure,
  fit,
  merge,
  readLog,
  readTable,
  type Log,
  type Previous,
  type Server,
  type Untagged,
  type Usage,
} from "./log.ts";
import type { History } from "./history.ts";
import { ago, duration, period, summarize, text } from "./report.ts";

const now = 1_800_000_000;
const week = 7 * 86400;
const usage = (hash: string, values: Partial<Usage> = {}): Usage => ({
  hash,
  runs: 10,
  failed: 0,
  refused: 0,
  totalMs: 1000,
  p95Ms: 100,
  servers: 1,
  readRows: 5000,
  readBytes: 2048,
  peakMemory: 1024,
  first: now - 2 * week,
  previous: {
    runs: 0,
    totalMs: 0,
    readRows: 0,
    readBytes: 0,
    peakMemory: 0,
  },
  ...values,
});
const server: Server = {
  name: "ch-1",
  version: "26.8.1.1",
  now,
  logStart: 0,
  logQueries: true,
  maySample: false,
  logMinMs: 0,
  logMinType: "QUERY_START",
  mayStopEarly: false,
};
const log = (rows: Usage[], values: Partial<Server> = {}): Log => ({
  database: "app",
  cluster: undefined,
  servers: [{ ...server, ...values }],
  incomplete: false,
  settingsHidden: false,
  compared: true,
  abandoned: false,
  serverId: "ch-1 1",
  limits: { time: true, memory: true, threads: true },
  usage: rows,
});
const options = {
  host: "db:8123",
  since: "7d",
  seconds: week,
  by: "time",
  limit: 20,
} as const;
const files = new Map([
  ["a", ["a.sql"]],
  ["b", ["b.sql", "copy.sql"]],
  ["c", ["c.sql"]],
]);

test("periods are hours or days, up to a year", () => {
  expect(period("1h")).toBe(3600);
  expect(period("7d")).toBe(week);
  expect(period("366d")).toBe(366 * 86400);
  for (const bad of ["", "0h", "0d", "367d", "9999h", "7", "1w", "-1d", "1.5d"])
    expect(period(bad), bad).toBeUndefined();
});

test("ranks by the chosen cost and names the files", () => {
  const read = log([
    usage("a", { totalMs: 5, readRows: 1, readBytes: 9, peakMemory: 2 }),
    usage("b", { totalMs: 9, readRows: 3, readBytes: 1, peakMemory: 1 }),
    usage("f", { totalMs: 7, readRows: 2, readBytes: 5, peakMemory: 3 }),
    usage("", { totalMs: 100 }),
  ]);
  const order = (by: "time" | "rows" | "bytes" | "memory") =>
    summarize(read, files, { ...options, by }).queries.map(
      (q) => q.versions[0]!.hash,
    );
  expect(order("time")).toEqual(["b", "f", "a"]);
  expect(order("rows")).toEqual(["b", "f", "a"]);
  expect(order("bytes")).toEqual(["a", "f", "b"]);
  expect(order("memory")).toEqual(["f", "a", "b"]);
  const result = summarize(read, files, { ...options, limit: 1 });
  expect(result).toMatchObject({
    queries: [{ files: ["b.sql", "copy.sql"] }],
    omitted: 2,
    untagged: { totalMs: 100 },
    unused: ["c.sql"],
    notes: [
      expect.stringMatching(
        /^1 query is not in your checkout's history\. Pull, or check out/,
      ),
      expect.stringMatching(/^Read from one server, ch-1/),
    ],
  });
});

test("shows shares of the whole period, not only of the listed queries", () => {
  const read = log([
    usage("a", { totalMs: 60 }),
    usage("b", { totalMs: 15 }),
    usage("", { totalMs: 25 }),
  ]);
  const output = text(summarize(read, files, { ...options, limit: 1 }), {
    tagged: 75,
    now,
  });
  expect(output).toContain("Untagged: 10 queries, 25% of the query time");
  expect(output).toContain("1 more query. Use --limit");
  // 0.29 * 100 is just under 29.
  expect(
    text(
      summarize(log([usage("", { totalMs: 29 }), usage("a")]), files, options),
      {
        tagged: 71,
        now,
      },
    ),
  ).toContain("29% of the query time");
  expect(output).toContain("No runs logged for 1 file of this project.");
  expect(output).toContain("Read from one server, ch-1");
});

test("tells a first-time user why nothing matches and what to do", () => {
  const untagged = text(
    summarize(log([usage("", { runs: 1234 })]), files, options),
    { tagged: 0, now },
  );
  expect(untagged).toContain("None of the 1,234 queries logged");
  expect(untagged).toContain("0.8.0 or later");
  expect(untagged).not.toContain("File ");
  const empty = text(summarize(log([]), files, options), { tagged: 0, now });
  expect(empty).toContain("no queries for this database in this period");
  expect(empty).toContain("CLICKBOX_URL names the database");
});

test("says when the totals can be too low", () => {
  const notes = (server: Partial<Server>) =>
    summarize(log([usage("a")], server), files, options).notes.slice(0, -1);
  expect(notes({})).toEqual([]);
  expect(notes({ logQueries: false })).toEqual([
    expect.stringContaining("Query logging is off"),
  ]);
  // With a sample, ClickHouse turns logging off for some queries at random.
  for (const logQueries of [true, false])
    expect(notes({ maySample: true, logQueries })).toEqual([
      expect.stringMatching(
        /^The server may log only a sample of this account's queries\. If your application has the same setting/,
      ),
    ]);
  expect(notes({ logMinMs: 500 })).toEqual([
    expect.stringContaining("at least 500 ms"),
  ]);
  expect(notes({ logMinType: "EXCEPTION_WHILE_PROCESSING" })).toEqual([
    expect.stringContaining("only this account's failed queries"),
  ]);
  expect(notes({ mayStopEarly: true })).toEqual([
    expect.stringContaining("stop early"),
    expect.stringContaining("part of the log can be missing"),
  ]);
  expect(notes({ logStart: now - week / 2 })).toEqual([
    expect.stringMatching(/^The log of this server starts at 20/),
    expect.stringContaining("no comparison with the previous 7d"),
  ]);
  // It covers this period, but not all of the one before.
  expect(notes({ logStart: now - 2 * week + 1 })).toEqual([
    expect.stringContaining("no comparison with the previous 7d"),
  ]);
  expect(notes({ logStart: now - 2 * week })).toEqual([]);
  const without = (time: boolean, memory: boolean, threads: boolean) =>
    summarize(
      { ...log([usage("a")]), limits: { time, memory, threads } },
      files,
      options,
    ).notes[0];
  expect(without(false, false, false)).toContain("on: time, memory, threads.");
  expect(without(true, true, false)).toContain("on: threads.");
});

test("formats durations", () => {
  expect([0, 999, 1500, 60_000, 3_725_000].map((ms) => duration(ms))).toEqual([
    "0 ms",
    "999 ms",
    "1.5 s",
    "1m 0s",
    "1h 2m",
  ]);
  // Bounds are rounded up.
  expect(
    [240, 9810, 59_999, 60_999, 3_725_000].map((ms) => duration(ms, true)),
  ).toEqual(["240 ms", "9.9 s", "1m 0s", "1m 1s", "1h 3m"]);
});

test("says why there is no comparison, whatever was logged", () => {
  for (const rows of [[], [usage("")], [usage("a")]]) {
    const { compared, notes } = summarize(
      log(rows, { logStart: now - 1.5 * week }),
      files,
      options,
    );
    expect(compared).toBe(false);
    expect(notes.join()).toContain(
      "no comparison with the previous 7d, because",
    );
  }
});

test("gives the same guidance in JSON as in text", () => {
  for (const rows of [[], [usage("")], [usage("a")]]) {
    const result = summarize(log(rows), files, options);
    const output = text(result, { tagged: 0, now });
    for (const note of result.notes) expect(output).toContain(note);
    expect(result.notes.at(-1)).toContain("Read from one server");
  }
  expect(summarize(log([usage("")]), files, options).notes[0]).toContain(
    "0.8.0 or later",
  );
});

test("summarizes more versions than a call can take arguments", () => {
  const rows = Array.from({ length: 200_000 }, (_, i) => usage("h" + i));
  expect(summarize(log(rows), files, options).omitted).toBe(199_980);
});

test("prints no text from a server error", () => {
  const error = (values: object) =>
    explainFailure(Object.assign(new Error("PROD_READER"), values), true);
  expect(error({ code: "999", type: "PROD_READER" })).toBe(
    "ClickHouse could not read the query log (error code 999).",
  );
  for (const code of ["ECONNREFUSED", "PROD_READER", undefined])
    expect(error({ code, type: "PROD_READER" })).toBe(
      "Could not connect to ClickHouse.",
    );
});

test("fits the limits to what an account may set", () => {
  const row = (
    name: string,
    values: { min?: string; max?: string; readonly?: string } = {},
  ) => ({ name, min: null, max: null, readonly: "0", ...values });
  expect(
    fit([
      row("readonly", { readonly: "1" }),
      row("max_threads", { max: "1" }),
      row("max_execution_time", { min: "1", max: "5" }),
      row("max_memory_usage", { min: "2000000000" }),
      row("timeout_overflow_mode"),
      row("read_overflow_mode", { max: "break" }),
      row("something_else"),
    ]),
  ).toEqual({
    max_threads: "1",
    max_execution_time: "5",
    max_memory_usage: "2000000000",
    timeout_overflow_mode: "throw",
  });
  expect(fit([row("readonly", { max: "0" }), row("max_threads")])).toEqual({
    max_threads: 2,
  });
});

const day = 86400;
const before = (runs: number, totalMs: number) => ({
  runs,
  totalMs,
  readRows: runs * 10,
  readBytes: 0,
  peakMemory: 500,
});
const at = (order: number) => ({ first: order, last: order });
// The current file has text "a". It had "old" and "older" before.
const past: History = {
  versions: new Map(
    (["older", "old", "a"] as const).map((hash, i) => [
      hash,
      { files: ["a.sql"], places: new Map([["a.sql", at(i)]]) },
    ]),
  ),
  names: new Map(),
};

test("adds up the versions of a file and keeps each of them", () => {
  const { queries, unused } = summarize(
    log([
      usage("a", { runs: 30, failed: 2, refused: 1, p95Ms: 50 }),
      usage("old", { runs: 10, p95Ms: 400, peakMemory: 9000 }),
      usage("b", { totalMs: 1 }),
    ]),
    files,
    options,
    past,
  );
  expect(queries).toHaveLength(2);
  expect(queries[0]).toMatchObject({
    files: ["a.sql"],
    deleted: [],
    runs: 40,
    failed: 2,
    refused: 1,
    totalMs: 2000,
    p95MsUpperBound: 400,
    peakMemory: 9000,
  });
  expect(
    Object.fromEntries(queries[0]!.versions.map((v) => [v.hash, v.current])),
  ).toEqual({ a: true, old: false });
  // One version has the same shape.
  expect(queries[1]!.versions).toMatchObject([{ hash: "b", current: true }]);
  expect(unused).toEqual(["c.sql"]);
});

test("names every file that a version can belong to", () => {
  const shared: History = {
    versions: new Map([
      ["x", { files: ["a.sql", "gone.sql"], places: new Map() }],
      ["y", { files: ["gone.sql"], places: new Map() }],
    ]),
    names: new Map(),
  };
  const result = summarize(
    log([usage("a"), usage("x", { totalMs: 9 }), usage("y", { totalMs: 5 })]),
    files,
    options,
    shared,
  );
  expect(result.queries.map((q) => [q.files, q.deleted])).toEqual([
    [["a.sql"], []],
    [["a.sql", "gone.sql"], ["gone.sql"]],
    [["gone.sql"], ["gone.sql"]],
  ]);
  const output = text(result, { tagged: 0, now });
  expect(output).toContain("a.sql, gone.sql (deleted) ");
});

test("compares the cost of a run, not the traffic", () => {
  const change = (
    values: Partial<Usage>,
    by: "time" | "rows" | "memory" = "time",
    changed: Partial<Log> = {},
  ) =>
    summarize({ ...log([usage("a", values)]), ...changed }, files, {
      ...options,
      by,
    }).queries[0]!.change;
  // Ten times the runs at the same cost each.
  expect(
    change({ runs: 1000, totalMs: 5000, previous: before(100, 500) }),
  ).toBeCloseTo(0);
  const slower = { runs: 100, totalMs: 1380, previous: before(100, 1000) };
  expect(change(slower)).toBeCloseTo(0.38);
  expect(change({ ...slower, readRows: 500 }, "rows")).toBeCloseTo(-0.5);
  expect(change({ ...slower, peakMemory: 1000 }, "memory")).toBeCloseTo(1);
  // Too few runs on either side.
  expect(change({ ...slower, runs: 19 })).toBeNull();
  expect(change({ ...slower, previous: before(19, 1000) })).toBeNull();
  // Nothing before, and nothing at all.
  expect(change({ ...slower, previous: before(100, 0) })).toBeNull();
  expect(change({ ...slower, totalMs: 0, previous: before(100, 0) })).toBe(0);
  const label = (totalMs: number, previous: Previous) =>
    text(
      summarize(
        log([usage("a", { runs: 100, totalMs, previous })]),
        files,
        options,
      ),
      { tagged: 0, now },
    ).split("\n")[3]!;
  expect(label(900, before(100, 1000))).toMatch(/ -10%$/);
  expect(label(901, before(100, 1000))).toMatch(/ same$/);
  expect(label(10_999_996, before(100, 10_000_000))).toMatch(/ same$/);
  expect(label(11_000_000, before(100, 10_000_000))).toMatch(/ \+10%$/);
  expect(label(3_299_999_999_999, before(100, 3e12))).toMatch(/ same$/);
  expect(label(3_300_000_000_000, before(100, 3e12))).toMatch(/ \+10%$/);
  expect(label(2_700_000_000_001, before(100, 3e12))).toMatch(/ same$/);
  expect(label(2_700_000_000_000, before(100, 3e12))).toMatch(/ -10%$/);
  expect(label(900, before(100, 0))).toMatch(/ was 0$/);
  expect(label(0, before(100, 0))).toMatch(/ same$/);
  expect(label(900, before(19, 1000))).toMatch(/ too few runs$/);
  expect(change(slower, "time", { compared: false })).toBeNull();
  expect(
    change(slower, "time", {
      servers: [{ ...server, logStart: now - 2 * week + 60 }],
    }),
  ).toBeNull();
  expect(
    change(slower, "time", { servers: [{ ...server, mayStopEarly: true }] }),
  ).toBeNull();
  // A sample has the same cost for each run, but it can miss the highest peak.
  const sampled = { servers: [{ ...server, maySample: true }] };
  expect(change(slower, "time", sampled)).toBeCloseTo(0.38);
  expect(change(slower, "rows", sampled)).toBeCloseTo(4);
  expect(change(slower, "memory", sampled)).toBeNull();
  expect(
    summarize({ ...log([usage("a", slower)]), ...sampled }, files, {
      ...options,
      by: "memory",
    }).notes.join(),
  ).toContain("because a sample can miss the run with the highest peak.");
  const show = (values: Partial<Usage>) =>
    text(summarize(log([usage("a", values)]), files, options), {
      tagged: 0,
      now,
    });
  expect(show(slower)).toMatch(/Time per run vs previous 7d\n.* \+38%\n/);
  expect(show({ ...slower, totalMs: 1050 })).toMatch(/ same\n/);
  expect(show({ ...slower, runs: 3 })).toMatch(/ too few runs\n/);
});

test("keeps the current numbers when both periods are too much", () => {
  const result = summarize(
    { ...log([usage("a")]), compared: false },
    files,
    options,
  );
  expect(result).toMatchObject({
    compared: false,
    queries: [{ runs: 10, previous: null, versions: [{ previous: null }] }],
  });
  expect(result.notes[0]).toContain("more time, memory or rows than allowed");
  // Nothing else may rely on the period before. "a" can have run in it.
  const rows = [
    usage("old", { runs: 40, first: now - 6.9 * day }),
    usage("a", { runs: 60, first: now - 3 * day }),
  ];
  const show = (compared: boolean, only?: string[]) =>
    text(
      summarize({ ...log(rows), compared }, files, { ...options, only }, past),
      { tagged: 2000, now, only },
    );
  expect(show(true)).toContain("(new version 3 days ago)");
  expect(show(false)).toMatchInlineSnapshot(`
    "db:8123, database app, last 7d, by total time

    File   Runs  Failed  Total       p95  Rows   Read  Peak memory
    a.sql   100       0    2 s  ≤ 100 ms   10K  4 KiB        1 KiB

    No runs logged for 3 files of this project.

    There is no comparison with the previous 7d, because reading both periods needed more time, memory or rows than allowed.

    Read from one server, ch-1 (ClickHouse 26.8.1.1). Each server keeps its own log, so queries that ran on others are not included."
  `);
  expect(show(false, ["a.sql"])).toMatchInlineSnapshot(`
    "db:8123, database app, last 7d

    a.sql
    Version                First seen  Runs  Failed  Total     p95  Rows   Read  Peak memory
    a (current)  2027-01-12 08:00 UTC    60       0    1 s  100 ms    5K  2 KiB        1 KiB
    old          2027-01-08 10:24 UTC    40       0    1 s  100 ms    5K  2 KiB        1 KiB

    There is no comparison with the previous 7d, because reading both periods needed more time, memory or rows than allowed.

    Read from one server, ch-1 (ClickHouse 26.8.1.1). Each server keeps its own log, so queries that ran on others are not included."
  `);
});

test("calls a version new only when the log and Git show it", () => {
  const since = (
    rows: Usage[],
    server: Partial<Server> = {},
    known: History | undefined = past,
  ) =>
    summarize(log(rows, server), files, options, known).queries[0]!
      .newVersionSince;
  const start = now - 2 * week;
  const fresh = [
    usage("old", { first: start, previous: before(50, 100) }),
    usage("a", { first: now - 3 * day }),
  ];
  expect(since(fresh)).toBe(new Date((now - 3 * day) * 1000).toISOString());
  const output = text(summarize(log(fresh), files, options, past), {
    tagged: 0,
    now,
  });
  expect(output).toContain("(new version 3 days ago)");

  // A rollback brings an earlier version back.
  expect(
    since([
      usage("a", { first: start }),
      usage("old", { first: now - 3 * day }),
    ]),
  ).toBeNull();
  // The newest version came in between, and an earlier one is back now.
  expect(
    since([
      usage("old", { first: start }),
      usage("a", { first: now - 5 * day }),
      usage("older", { first: now - 2 * day }),
    ]),
  ).toBe(new Date((now - 5 * day) * 1000).toISOString());
  // The log cannot tell which of two versions came first in one second.
  expect(
    since([
      usage("older", { first: start }),
      usage("a", { first: now - 2 * day }),
      usage("old", { first: now - 2 * day }),
    ]),
  ).toBe(new Date((now - 2 * day) * 1000).toISOString());
  const apart = new Map(past.versions);
  apart.set("a", {
    files: ["a.sql", "b.sql"],
    places: new Map([
      ["a.sql", at(2)],
      ["b.sql", at(2)],
    ]),
  });
  expect(
    summarize(
      log([
        usage("older", { first: start }),
        usage("a", { first: now - 2 * day }),
        usage("old", { first: now - 2 * day }),
      ]),
      files,
      options,
      { ...past, versions: apart },
    ).queries.map((q) => q.newVersionSince),
  ).toEqual([null, null]);
  // A branch had the two in another order than the main line.
  const twice = new Map(past.versions);
  twice.set("a", {
    files: ["a.sql"],
    places: new Map([["a.sql", { first: 0.5, last: 3 }]]),
  });
  expect(since(fresh, {}, { ...past, versions: twice })).toBeNull();
  // The newer version that ran before it can also be another file's, which
  // had it before this file or after.
  for (const other of [-1, 9]) {
    const places = new Map([
      ["a.sql", at(2)],
      ["b.sql", at(other)],
    ]);
    const shared: History = {
      ...past,
      versions: new Map([
        ...past.versions,
        ["a", { files: ["a.sql", "b.sql"], places }],
      ]),
    };
    expect(
      summarize(
        log([
          usage("older", { first: now - 12 * day }),
          usage("a", { first: now - 6 * day }),
          usage("old", { first: now - 2 * day }),
        ]),
        files,
        options,
        shared,
      ).queries.map((q) => q.newVersionSince),
    ).toEqual([null, null]);
  }
  // The log starts later than this period, so it may have run before.
  expect(since(fresh, { logStart: now - 6 * day })).toBeNull();
  // Earlier runs can be missing from what was read.
  for (const partial of [
    { mayStopEarly: true },
    { maySample: true },
    { logMinMs: 100 },
    { logMinType: "EXCEPTION_WHILE_PROCESSING" },
  ])
    expect(since(fresh, partial)).toBeNull();
  // It ran in the first hours that the log holds.
  expect(
    since(
      [
        usage("old", { first: now - week - 60 }),
        usage("a", { first: now - week + 60 }),
      ],
      { logStart: now - week - 60 },
    ),
  ).toBeNull();
  // It already ran in the previous period.
  expect(since([fresh[0]!, usage("a", { first: now - 8 * day })])).toBeNull();
  // The first version of a file is not a new version of it.
  expect(since([fresh[1]!])).toBeNull();
  // An earlier commit that is not in this clone may have had it already.
  expect(
    since(fresh, {}, { ...past, missing: "this is a shallow clone" }),
  ).toBeNull();
  // Git does not know when it was made.
  const partial = { ...past, versions: new Map(past.versions) };
  partial.versions.delete("a");
  expect(
    summarize(log(fresh), files, options, partial).queries.map(
      (q) => q.newVersionSince,
    ),
  ).toEqual([null]);
});

test("shows every version of one file", () => {
  const rows = [
    usage("a", { runs: 25, failed: 3, refused: 1, first: now - 3 * day }),
    usage("old", { runs: 5, previous: before(40, 4000) }),
    usage("b"),
  ];
  const result = summarize(
    log(rows),
    files,
    { ...options, limit: 1, only: ["a.sql"] },
    past,
  );
  expect(result.queries.map((q) => q.files)).toEqual([["a.sql"]]);
  expect(result.omitted).toBe(0);
  const output = text(result, { tagged: 0, now, only: ["a.sql"] });
  expect(output).toMatch(/^a \(current\) +2027-/m);
  expect(output).toMatch(/^old +20/m);
  expect(output).toContain("Failed: 1 before running, 2 while running.");
  expect(output).toMatch(/^Time per run vs previous 7d: .*new version 3 days/m);
  expect(
    text(summarize(log(rows), files, { ...options, only: ["c.sql"] }, past), {
      tagged: 0,
      now,
      only: ["c.sql"],
    }),
  ).toContain("No runs logged for c.sql.");
  // The version that runs can be one that this checkout does not have.
  const unknown = text(
    summarize(log([usage("f")]), files, { ...options, only: ["c.sql"] }, past),
    { tagged: 0, now, only: ["c.sql"] },
  );
  expect(unknown).toContain("No runs logged for c.sql.");
  expect(unknown).toContain(
    "1 query is not in your checkout's history. Pull, or check out",
  );
});

test("says why an older version can be unknown", () => {
  const note = (known?: History) =>
    summarize(log([usage("f")]), files, options, known).notes[0];
  expect(note(past)).toContain("check out the branch that you deploy from.");
  expect(note({ ...past, missing: "this is a shallow clone" })).toContain(
    "because this is a shallow clone.",
  );
  expect([90, 5400, 47 * 3600, 3 * day].map(ago)).toEqual([
    "1 minute ago",
    "1 hour ago",
    "47 hours ago",
    "3 days ago",
  ]);
});

test("says that the history is incomplete when every version is known", () => {
  const { notes } = summarize(log([usage("a")]), files, options, {
    ...past,
    missing: "only the newest 50,000 versions were read",
  });
  expect(notes).toContain(
    "Older versions can be missing here, because only the newest 50,000 versions were read.",
  );
});

it.live.each([
  ["accepts no settings", "max_execution_time 1  \nmax_threads 1  "],
  ["allows only no time limit", "max_execution_time 0  0\nmax_threads 1  "],
  ["has settings that take too long to read", undefined],
  ["limits the size of a result", "max_execution_time 1  ", "396"],
])("reads one period when an account %s", ([, lines, refusal]) =>
  Effect.gen(function* () {
    const requests: string[] = [];
    // Refuses all settings, like an account with readonly=1. Never answers the
    // first query that it accepts, or refuses its result.
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const http = createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const params = new URL(request.url!, "http://localhost")
              .searchParams;
            const fail = (code: string) => {
              response.statusCode = 500;
              response.setHeader("X-ClickHouse-Exception-Code", code);
              response.end(`Code: ${code}. DB::Exception: No. (REFUSED)`);
            };
            if (params.has("max_threads")) return fail("164");
            const settings = !body.includes("system.query_log");
            if (settings && lines === undefined) return;
            if (!settings) requests.push(body);
            if (!settings && requests.length === 1)
              return refusal && fail(refusal);
            response.end(
              JSON.stringify({
                data: [
                  settings
                    ? { lines }
                    : {
                        name: "ch-1",
                        now: "1000",
                        older: "1",
                        logProbability: "1",
                        logMinMs: "0",
                        logMinType: "QUERY_START",
                        logQueries: "1",
                        lines: "",
                      },
                ],
              }),
            );
          });
        });
        http.listen(0, "127.0.0.1", () => resume(Effect.succeed(http)));
      }),
      (http) =>
        Effect.sync(() => {
          http.closeAllConnections();
          http.close();
        }),
    );
    const { port } = server.address() as AddressInfo;
    const found = yield* readLog(3600).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            CLICKBOX_URL: `http://127.0.0.1:${port}/app?request_timeout=300`,
          }),
        ),
      ),
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("INTERVAL 7200 SECOND");
    expect(requests[1]).not.toContain("INTERVAL 7200 SECOND");
    // Estimates have fractions, and p95 is used as an upper bound.
    expect(requests[1]).toMatch(/toUInt64\(ceil\([^\n]*quantileTDigestIf/);
    expect(found).toMatchObject({ compared: false, abandoned: !refusal });
    // Also when the log has nothing for this project.
    expect(found.usage).toEqual([]);
    const { notes } = summarize(found, files, options);
    const warned = notes.join("\n").includes("That query may still be running");
    expect(warned).toBe(!refusal);
  }),
);

it.live("shows no numbers that another server of the cluster computed", () =>
  Effect.gen(function* () {
    let readers: string[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const http = createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const servers = readers.map((read, i) =>
              JSON.stringify({ name: "ch-" + i, id: "id", readers: read }),
            );
            response.end(
              JSON.stringify({
                data: [
                  body.includes("clusterAllReplicas")
                    ? { servers: servers.join("\n"), skips: "0", sent: "" }
                    : { database: "app", reader: "ch-0 id", sent: "" },
                ],
              }),
            );
          });
        });
        http.listen(0, "127.0.0.1", () => resume(Effect.succeed(http)));
      }),
      (http) =>
        Effect.sync(() => {
          http.closeAllConnections();
          http.close();
        }),
    );
    const { port } = server.address() as AddressInfo;
    const read = readLog(3600, "pair").pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            CLICKBOX_URL: `http://127.0.0.1:${port}/app`,
          }),
        ),
      ),
    );
    readers = ["ch-0 id", "ch-1 id"];
    expect((yield* read).servers).toHaveLength(2);
    // All of the second row, or only a part of it.
    for (const second of ["ch-0 id", "ch-0 id\nch-1 id"]) {
      readers = ["ch-0 id", second];
      expect((yield* Effect.flip(read)).message).toContain(
        "returned numbers of one server of cluster pair for another one",
      );
    }
  }),
);

it.live("reads a table only from the server whose log it read", () =>
  Effect.gen(function* () {
    let requests = 0;
    let hidden = false;
    let denied = false;
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        // As a load balancer in front of three servers.
        const http = createServer((_, response) => {
          if (denied) {
            response.statusCode = 500;
            response.setHeader("X-ClickHouse-Exception-Code", "497");
            return response.end("Code: 497. DB::Exception: No. (DENIED)");
          }
          const id = "ch-" + ((requests++ % 3) + 1);
          response.end(
            JSON.stringify({
              data: [
                {
                  server: id,
                  engine: "MergeTree",
                  rows: "5",
                  ddl: hidden ? "" : "On " + id,
                },
              ],
            }),
          );
        });
        http.listen(0, "127.0.0.1", () => resume(Effect.succeed(http)));
      }),
      (http) =>
        Effect.sync(() => {
          http.closeAllConnections();
          http.close();
        }),
    );
    const { port } = server.address() as AddressInfo;
    const from = (id: string) =>
      readTable("t", id).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              CLICKBOX_URL: `http://127.0.0.1:${port}/app`,
            }),
          ),
        ),
      );
    expect(yield* from("ch-3")).toEqual({
      engine: "MergeTree",
      rows: 5,
      ddl: "On ch-3",
    });
    requests = 0;
    expect(yield* from("ch-9")).toBe("another server");
    expect(requests).toBe(5);
    // Without SHOW COLUMNS on ClickHouse 26.12.
    hidden = true;
    expect(yield* from("ch-1")).toBeUndefined();
    denied = true;
    expect((yield* Effect.flip(from("ch-1"))).message).toContain(
      "GRANT SELECT ON system.tables TO <account>",
    );
  }),
);

test("marks the version that the named file has now", () => {
  // a.sql had "b" before, which b.sql has now.
  const moved: History = {
    versions: new Map([
      ["b", { files: ["a.sql", "b.sql"], places: new Map() }],
    ]),
    names: new Map(),
  };
  const current = (only?: string[]) =>
    Object.fromEntries(
      summarize(
        log([usage("a"), usage("b")]),
        new Map([
          ["a", ["a.sql"]],
          ["b", ["b.sql"]],
        ]),
        { ...options, only },
        moved,
      ).queries.flatMap((q) => q.versions.map((v) => [v.hash, v.current])),
    );
  expect(current()).toEqual({ a: true, b: true });
  expect(current(["a.sql"])).toEqual({ a: true, b: false });
  expect(current(["b.sql"])).toEqual({ b: true });
});

// Two servers of a cluster, where "a" is new and ran on both.
const pair = (
  second: Partial<Server> = {},
  values: Partial<Log> = {},
  [one, two] = [
    { runs: 40, totalMs: 4000, p95Ms: 120, previous: before(30, 3000) },
    { runs: 20, totalMs: 5000, p95Ms: 1230, previous: before(30, 3000) },
  ],
): Log => ({
  ...log([]),
  cluster: "pair",
  servers: [server, { ...server, name: "ch-2", ...second }],
  usage: merge([
    usage("old", {
      runs: 0,
      totalMs: 0,
      servers: 0,
      previous: one.previous,
    }),
    usage("a", { ...one, first: now - 2 * day, previous: before(0, 0) }),
    usage("old", {
      runs: 0,
      totalMs: 0,
      servers: 0,
      previous: two.previous,
    }),
    usage("a", { ...two, first: now - 3 * day, previous: before(0, 0) }),
  ]),
  ...values,
});

test("adds up the servers of a cluster", () => {
  const result = summarize(pair(), files, options, past);
  expect(result).toMatchObject({
    cluster: "pair",
    complete: true,
    compared: true,
    servers: [
      { name: "ch-1", version: "26.8.1.1" },
      { name: "ch-2", version: "26.8.1.1" },
    ],
    queries: [
      {
        runs: 60,
        totalMs: 9000,
        previous: { runs: 60, totalMs: 6000 },
        change: 0.5,
        // The earliest of the servers.
        newVersionSince: new Date((now - 3 * day) * 1000).toISOString(),
        versions: [
          { hash: "a", runs: 60, p95Ms: 1230, servers: 2 },
          { hash: "old", runs: 0, servers: 0, previous: { runs: 60 } },
        ],
      },
    ],
    notes: [
      "Read from 2 servers of cluster pair: ch-1 (ClickHouse 26.8.1.1), ch-2 (ClickHouse 26.8.1.1).",
    ],
  });
  // One version, but the p95 of each server is all that is known.
  for (const only of [undefined, ["a.sql"]])
    expect(text(result, { tagged: 0, now, only })).toContain(" ≤ 1.3 s ");
  const many = Array.from({ length: 12 }, (_, i) => ({
    ...server,
    name: "s" + String(i).padStart(2, "0"),
  }));
  expect(
    summarize(pair({}, { servers: many }), files, options).notes.at(-1),
  ).toMatch(
    /^Read from 12 servers .* s09 \(ClickHouse 26\.8\.1\.1\) and 2 more\.$/,
  );
});

test.each([
  [
    "did not answer",
    pair({}, { incomplete: "did not answer" }),
    "because a server can be missing",
    "At least one server of cluster pair did not answer. Its queries are missing",
  ],
  [
    "can be missing",
    pair({}, { incomplete: "unknown" }),
    "because a server can be missing",
    "settings leave out servers of the cluster that do not answer",
  ],
  [
    "has a shorter log",
    pair({ logStart: now - 12 * day }),
    "because the shortest log of these servers starts at 2027-01-03 08:00 UTC.",
    undefined,
  ],
  [
    "has a log that starts in the period",
    pair({ logStart: now - 6 * day }),
    "because the shortest log of these servers starts at",
    "The shortest log of these servers starts at",
  ],
  [
    "leaves out quick queries",
    pair({ logMinMs: 100 }),
    "because a server of this cluster may not log every query",
    "A server of this cluster logs only this account's queries that take at least 100 ms",
  ],
  [
    "may log a sample",
    pair({ maySample: true }),
    "because a server of this cluster may not log every query",
    "A server of this cluster may log only a sample of this account's queries",
  ],
  [
    "logs only failures",
    pair({ logMinType: "EXCEPTION_WHILE_PROCESSING" }),
    "because a server of this cluster may not log every query",
    "A server of this cluster logs only this account's failed queries",
  ],
  [
    "logs nothing",
    pair({ logQueries: false }),
    "because a server of this cluster may not log every query",
    "Query logging is off for this account on a server of this cluster",
  ],
  [
    "logs nothing, like the others",
    pair({}, { servers: [1, 2].map(() => ({ ...server, logQueries: false })) }),
    "because a server of this cluster may not log every query",
    "Query logging is off for this account on a server of this cluster",
  ],
  [
    "can have settings that are hidden",
    pair({}, { settingsHidden: true }),
    "because a server of this cluster may not log every query",
    "hide those on the other servers",
  ],
  [
    "can stop early",
    pair({ mayStopEarly: true }),
    "because part of the log can be missing",
    "let ClickHouse stop early",
  ],
])("compares nothing when a server %s", (_, read, reason, note) => {
  const result = summarize(read, files, options, past);
  expect(result).toMatchObject({
    compared: false,
    complete: !read.incomplete && !read.servers.some((s) => s.mayStopEarly),
    queries: [
      { runs: 60, previous: null, change: null, newVersionSince: null },
    ],
  });
  const notes = result.notes.join("\n");
  expect(notes).toContain("no comparison with the previous 7d, " + reason);
  if (note) expect(notes).toContain(note);
  expect(text(result, { tagged: 0, now })).not.toMatch(
    /new version|vs previous/,
  );
});

test("still says that logging is off when another server samples", () => {
  const off = { ...server, logQueries: false };
  const notes = summarize(
    pair({}, { servers: [off, { ...server, maySample: true }] }),
    files,
    options,
  ).notes.join("\n");
  expect(notes).toContain("Query logging is off for this account on a server");
  expect(notes).toContain("may log only a sample");
});

test("lists untagged queries", () => {
  const hash = "18446744073709551615";
  const query = (values: Partial<Untagged>): Untagged => ({
    ...usage(hash, { runs: 40, totalMs: 6000, previous: before(40, 4000) }),
    kind: "Select",
    tables: ["app.a", "app.b", "crm.c", "numbers()", "url()"],
    ...values,
  });
  const read = (queries: Untagged[], cut = false) =>
    summarize(
      {
        ...log([usage("", { runs: 60, totalMs: 9000 })]),
        untagged: { queries, cut },
      },
      files,
      { ...options, limit: 2 },
    );
  const found = read([
    query({ hash: "1", totalMs: 1, tables: [], kind: null }),
    query({ hash: "2", totalMs: 2, tables: ["app.x\ny"] }),
    query({}),
  ]);
  expect(found.untagged).toMatchObject({
    runs: 60,
    omitted: 1,
    queries: [
      { hash, kind: "Select", runs: 40, previous: { runs: 40 }, change: 0.5 },
      { hash: "2" },
    ],
  });
  const shown = text(found, { tagged: 1000, now });
  expect(shown).toMatch(
    /^18446744073709551615 +Select +a, b, crm\.c and 2 more +40 .* \+50%$/m,
  );
  expect(shown).toMatch(/^2 +Select +x\?y +40 /m);
  expect(shown).toContain("1 more query. Use --limit");
  expect(shown).toContain("Untagged: 60 queries, 90% of the query time");
  const many = Array.from({ length: 100 }, (_, i) => "app.t" + i);
  expect(text(read([query({ tables: many })]), { tagged: 0, now })).toContain(
    "t0, t1, t2 and at least 97 more",
  );
  expect(found.notes.join()).not.toContain("different untagged queries");
  expect(read([query({})], true).notes.join()).toContain(
    "more than 10,000 different untagged queries",
  );
  // One server knows all runs of the queries that it lists. Several do not.
  expect(read([query({})], true).untagged?.queries?.[0]?.change).toBe(0.5);
  const part = summarize(
    pair(
      {},
      {
        usage: [usage("", { runs: 60 })],
        untagged: { queries: [query({})], cut: true },
      },
    ),
    files,
    options,
  );
  expect(part.untagged?.queries).toMatchObject([
    { runs: 40, previous: null, change: null },
  ]);
  expect(part.notes.join()).toContain("and they are not compared");
  const none = summarize(log([usage("a")]), files, options);
  const empty = text(none, { tagged: 1000, now, listUntagged: true });
  expect(empty).toContain("No untagged queries logged for this database.");
  expect(empty).not.toContain("a.sql");
  // There is no higher limit to use.
  const all = text(
    {
      ...found,
      untagged: {
        ...found.untagged!,
        queries: Array(9999).fill(found.untagged!.queries![0]),
      },
    },
    { tagged: 0, now },
  );
  expect(all).toContain("1 more query.");
  expect(all).not.toContain("Use --limit");
  // Nothing extra without the option.
  expect(
    summarize(log([usage("")]), files, options).untagged,
  ).not.toHaveProperty("queries");
});

test("does not let another server's clock hide a gap in a log", () => {
  // The first log misses two seconds. The other clock is three seconds ahead.
  const short = { ...server, logStart: now - 2 * week + 2 };
  const ahead = { ...server, name: "ch-2", now: now + 3 };
  for (const servers of [
    [short, ahead],
    [ahead, short],
  ])
    expect(
      summarize(pair({}, { servers }), files, options, past),
    ).toMatchObject({
      compared: false,
      queries: [{ change: null, newVersionSince: null }],
    });
});

test("does not call a version new that another clock puts in the period before", () => {
  // Three seconds ahead, so its period starts after this first run.
  const ahead = { ...server, name: "ch-2", now: now + 3 };
  const read = pair({}, { servers: [server, ahead] });
  const first = now - week + 1;
  const { queries } = summarize(
    {
      ...read,
      usage: [
        usage("old", { runs: 30, previous: before(30, 3000) }),
        usage("a", { runs: 0, servers: 0, first, previous: before(30, 3000) }),
      ],
    },
    files,
    options,
    past,
  );
  expect(queries).toMatchObject([{ runs: 30, newVersionSince: null }]);
});

test("does not order first runs by clocks that can differ", () => {
  const since = (
    rows: [hash: string, first: number][],
    clocks: number[] = [0, 0],
  ) =>
    summarize(
      {
        ...pair(
          {},
          {
            cluster: clocks.length > 1 ? "pair" : undefined,
            servers: clocks.map((ahead) => ({ ...server, now: now + ahead })),
          },
        ),
        usage: rows.map(([hash, first]) => usage(hash, { first })),
      },
      files,
      options,
      past,
    ).queries[0]!.newVersionSince;
  const at = now - 3 * day;
  const date = (time: number) => new Date(time * 1000).toISOString();
  // The older version may have come second, so "a" is not an update of it.
  const close = [
    ["old", at],
    ["a", at + 2],
  ] satisfies [string, number][];
  expect(since(close)).toBeNull();
  expect(
    since([
      ["old", at],
      ["a", at + 60],
    ]),
  ).toBeNull();
  expect(
    since([
      ["old", at],
      ["a", at + 61],
    ]),
  ).toBe(date(at + 61));
  // One clock is known to be five minutes ahead.
  expect(
    since(
      [
        ["old", at],
        ["a", at + 300],
      ],
      [0, 300],
    ),
  ).toBeNull();
  // One server has one clock.
  expect(since(close, [0])).toBe(date(at + 2));
  // "a" may have run before "old", which is then a rollback.
  expect(
    since([
      ["older", at - day],
      ["old", at],
      ["a", at + 2],
    ]),
  ).toBe(date(at + 2));
  const twice = new Map(past.versions);
  twice.delete("a");
  expect(
    summarize(
      {
        ...pair(),
        usage: [
          usage("older", { first: at - day }),
          usage("old", { first: at }),
          usage("a", { first: at + 2 }),
        ],
      },
      files,
      options,
      { ...past, versions: twice },
    ).queries[0]!.newVersionSince,
  ).toBeNull();
});

test("explains failures of a cluster", () => {
  const explain = (code: string, cluster?: string) =>
    explainFailure(
      Object.assign(new Error("PROD_READER"), { code }),
      true,
      cluster,
    );
  expect(explain("701", "pair")).toContain("has no cluster pair");
  expect(explain("279", "pair")).toContain("may not leave it out");
  expect(explain("210", "pair")).toContain("was lost");
  expect(explain("516", "pair")).toContain(
    "refused the connection from another",
  );
  expect(explain("497", "pair")).toMatch(
    /on every server\n {2}GRANT SELECT\(event_date, .*\) ON system\.query_log TO <account>\n {2}GRANT READ ON REMOTE TO <account>$/,
  );
  expect(explain("497")).not.toContain("REMOTE");
  expect(explain("516")).toContain("credentials in CLICKBOX_URL");
});
