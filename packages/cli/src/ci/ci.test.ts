import { expect, test } from "vitest";
import { historyFaults } from "./history.ts";
import { markdown, status, type Finding, type Report } from "./report.ts";

const steps = (...entries: string[]) =>
  new Map(
    entries.map((entry): [string, string | undefined] => {
      const [name, digest = "same"] = entry.split("=");
      return [name!, digest === "invalid" ? undefined : digest];
    }),
  );

test("finds migrations that a deployed database refuses", () => {
  const start = steps("1_a", "2_b");
  const faults = (branch: string[], tip = start) =>
    historyFaults(start, steps(...branch), tip).map((f) => [
      f.migration,
      f.message.match(/removed|edited|sorts before \w+|\w+ with the same/)?.[0],
    ]);
  expect(faults(["1_a", "2_b"])).toEqual([]);
  expect(faults(["1_a", "2_b", "3_c"])).toEqual([]);
  expect(faults(["1_a", "2_b=other"])).toEqual([["2_b", "edited"]]);
  expect(faults(["1_a"])).toEqual([["2_b", "removed"]]);
  expect(faults(["1_a", "1_z", "2_b"])).toEqual([["1_z", "sorts before 2_b"]]);
  // The base branch gained a migration after this branch started.
  const moved = steps("1_a", "2_b", "4_d");
  expect(faults(["1_a", "2_b", "3_c"], moved)).toEqual([
    ["3_c", "sorts before 4_d"],
  ]);
  expect(faults(["1_a", "2_b", "5_e"], moved)).toEqual([]);
  // One of its later migrations is on this branch too.
  expect(faults(["1_a", "2_b", "3_c", "4_d"], moved)).toEqual([
    ["3_c", "sorts before 4_d"],
  ]);
  expect(faults(["1_a", "2_b", "4_d"], moved)).toEqual([]);
  expect(
    historyFaults(start, steps("1_a", "2_b", "4_d=other"), moved),
  ).toMatchObject([
    { migration: "4_d", message: expect.stringContaining("different") },
  ]);
  // Both branches made the same correction.
  const fixed = steps("1_a", "2_b=other");
  expect(historyFaults(start, fixed, fixed)).toEqual([]);
  expect(faults([])).toHaveLength(2);
  // That is not a removal.
  expect(faults(["1_a", "2_b"], moved)).toEqual([]);
  expect(historyFaults(steps(), steps("1_a"), steps())).toEqual([]);
  // Both would be valid alone. The merged directory is not.
  expect(faults(["1_a", "2_b", "4_z"], moved)).toEqual([
    ["4_z", "4_d with the same"],
  ]);
  // Nothing can have run a migration that Clickbox cannot read.
  const broken = steps("1_a", "2_b=invalid");
  expect(historyFaults(broken, steps("1_a", "1_c"), broken)).toEqual([]);
  expect(historyFaults(broken, steps("1_a=other"), broken)).toMatchObject([
    { migration: "1_a" },
  ]);
  // Two repairs of it conflict, unless they are the same.
  const repaired = steps("1_a", "2_b=x");
  expect(historyFaults(broken, repaired, broken)).toEqual([]);
  expect(historyFaults(broken, repaired, repaired)).toEqual([]);
  expect(historyFaults(broken, broken, repaired)).toEqual([]);
  expect(historyFaults(broken, steps("1_a"), repaired)).toMatchObject([
    { migration: "2_b", message: expect.stringContaining("removed") },
  ]);
  expect(historyFaults(broken, steps("1_a", "2_b=y"), repaired)).toMatchObject([
    { migration: "2_b", message: expect.stringContaining("different") },
  ]);
});

const report = (over: Partial<Report> = {}): Report => ({
  version: 1,
  base: "0123456789",
  problems: [],
  reviews: [],
  schema: [],
  queries: { checked: 2, added: 0, removed: 0, changed: 0 },
  unchecked: [],
  ...over,
});
const finding = (over: Partial<Finding> = {}): Finding => ({
  kind: "query",
  subject: "queries/a.sql",
  message: "is not valid.",
  ...over,
});

test("exits by the most serious outcome", () => {
  const loss = finding({ kind: "data-loss" });
  const unchecked = (failed: boolean) => [
    { part: "Queries", reason: "No engine", failed },
  ];
  expect(status(report(), [])).toBe(0);
  expect(status(report({ reviews: [loss] }), [])).toBe(0);
  expect(status(report({ reviews: [loss] }), ["rewrite"])).toBe(0);
  expect(status(report({ reviews: [loss] }), ["data-loss"])).toBe(1);
  expect(status(report({ problems: [finding()] }), [])).toBe(1);
  expect(status(report({ problems: [finding({ existing: true })] }), [])).toBe(
    1,
  );
  expect(status(report({ unchecked: unchecked(false) }), [])).toBe(0);
  expect(
    status(report({ problems: [finding()], unchecked: unchecked(true) }), []),
  ).toBe(2);
});

test("puts the most serious findings first and keeps a quiet report short", () => {
  expect(markdown(report())).toBe(
    [
      "## Clickbox: no problems found",
      "",
      "No schema changes. 2 queries checked.",
      "",
      "Compared with `01234567` without connecting to a database.",
    ].join("\n"),
  );
  const text = markdown(
    report({
      problems: [
        finding({ subject: "old.sql", existing: true }),
        finding({ subject: "new.sql" }),
      ],
      reviews: [
        finding({ kind: "deploy", subject: "d" }),
        finding({ kind: "contract", subject: "c" }),
        finding({ kind: "data-loss", subject: "l" }),
      ],
    }),
  );
  expect(text).toContain("## Clickbox: 2 problems, 3 things to review");
  const order = [
    "Must fix",
    "`new.sql`",
    "Already broken before this change",
    "`old.sql`",
    "Data loss:** `l`",
    "Changed types:** `c`",
    "Deployment:** `d`",
  ].map((part) => text.indexOf(part));
  expect(order).not.toContain(-1);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
  expect(
    markdown(
      report({ unchecked: [{ part: "Queries", reason: "x", failed: true }] }),
    ),
  ).toContain("## Clickbox: could not check everything");
});

test("renders names and messages from the branch as inert text", () => {
  const hostile =
    "a`\n\n# <img src=x> [x](http://evil.example) www.evil.example, @team";
  const text = markdown(
    report({
      problems: [
        finding({ subject: hostile, message: hostile, details: [hostile] }),
      ],
      schema: [{ name: hostile, status: "added" }],
      unchecked: [{ part: "Queries", reason: hostile, failed: true }],
    }),
  );
  // What is left outside code spans has no markup, links or mentions.
  const outside = text
    .split("\n")
    .map((line) => {
      expect(line.split("`").length % 2, line).toBe(1);
      return line.replace(/`[^`]*`/g, "");
    })
    .join("\n");
  expect(outside).not.toMatch(/[<>@[\]]|www|http|evil/);
  expect(outside.match(/^#/gm)).toHaveLength(1);
});

test("limits long reports", () => {
  const text = markdown(
    report({
      problems: Array.from({ length: 500 }, (_, i) =>
        finding({
          subject: "q" + i,
          details: Array.from({ length: 50 }, () => "x".repeat(1000)),
        }),
      ),
    }),
  );
  expect(text).toContain("- and 470 more");
  expect(text).toContain("  - and 40 more");
});
