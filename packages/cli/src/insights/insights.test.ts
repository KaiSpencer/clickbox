import { expect, test } from "vitest";
import { explainFailure, fit, type Log, type Usage } from "./log.ts";
import { duration, period, summarize, text } from "./report.ts";

const now = 1_800_000_000;
const week = 7 * 86400;
const usage = (hash: string, values: Partial<Usage> = {}): Usage => ({
  hash,
  runs: 10,
  failed: 0,
  totalMs: 1000,
  p95Ms: 100,
  readRows: 5000,
  readBytes: 2048,
  peakMemory: 1024,
  first: now - week,
  ...values,
});
const log = (rows: Usage[], server: Partial<Log["server"]> = {}): Log => ({
  server: {
    name: "ch-1",
    database: "app",
    version: "26.8.1.1",
    now,
    logQueries: true,
    logProbability: 1,
    logMinMs: 0,
    logMinType: "QUERY_START",
    mayStopEarly: false,
    ...server,
  },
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
    summarize(read, files, { ...options, by }).queries.map((q) => q.hash);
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
      expect.stringMatching(/^1 query matches no file here/),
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
  });
  expect(output).toContain("Untagged: 10 queries, 25% of the query time");
  expect(output).toContain("1 more query. Use --limit");
  expect(output).toContain("No runs logged for 1 file of this project.");
  expect(output).toContain("Read from one server, ch-1");
});

test("tells a first-time user why nothing matches and what to do", () => {
  const untagged = text(
    summarize(log([usage("", { runs: 1234 })]), files, options),
    { tagged: 0 },
  );
  expect(untagged).toContain("None of the 1,234 queries logged");
  expect(untagged).toContain("0.8.0 or later");
  expect(untagged).not.toContain("File ");
  const empty = text(summarize(log([]), files, options), { tagged: 0 });
  expect(empty).toContain("no queries for this database in this period");
  expect(empty).toContain("CLICKBOX_URL names the database");
});

test("says when the totals can be too low", () => {
  const notes = (server: Partial<Log["server"]>, first = now - week) =>
    summarize(log([usage("a", { first })], server), files, options).notes.slice(
      0,
      -1,
    );
  expect(notes({})).toEqual([]);
  expect(notes({ logQueries: false })).toEqual([
    expect.stringContaining("Query logging is off"),
  ]);
  expect(notes({ logProbability: 0.1 })).toEqual([
    expect.stringContaining("about 10%"),
  ]);
  expect(notes({ logProbability: 0.29 })).toEqual([
    expect.stringContaining("about 29%"),
  ]);
  expect(notes({ logMinMs: 500 })).toEqual([
    expect.stringContaining("at least 500 ms"),
  ]);
  expect(notes({ logMinType: "EXCEPTION_WHILE_PROCESSING" })).toEqual([
    expect.stringContaining("only this account's failed queries"),
  ]);
  expect(notes({ mayStopEarly: true })).toEqual([
    expect.stringContaining("stop early"),
  ]);
  // A log that covers most of the period needs no warning.
  expect(notes({}, now - week * 0.95)).toEqual([]);
  expect(notes({}, now - week / 2)).toEqual([
    expect.stringContaining("part of the log is missing"),
  ]);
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
  expect([0, 999, 1500, 60_000, 3_725_000].map(duration)).toEqual([
    "0 ms",
    "999 ms",
    "1.5 s",
    "1m 0s",
    "1h 2m",
  ]);
});

test("gives the same guidance in JSON as in text", () => {
  for (const rows of [[], [usage("")], [usage("a")]]) {
    const result = summarize(log(rows), files, options);
    const output = text(result, { tagged: 0 });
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
