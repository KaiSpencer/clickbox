import { expect, test } from "vitest";
import { compare, type Contract } from "./impact.ts";

test("follows changed sources through cycles and distinguishes unchanged, fixed and dynamic SQL", () => {
  const views = [
    ["one", "a", "b"],
    ["two", "b", "c"],
    ["three", "c", "b"],
    ["other", "x", "y"],
  ].map(([name, source, destination]) => ({
    name: name!,
    source: source!,
    destination: destination!,
    review: [],
  }));
  const invalid: Contract = {
    mismatch: undefined,
    error: { code: "CB1003", message: "UNKNOWN_TABLE" },
  };
  const valid: Contract = {
    kind: "query",
    dynamic: false,
    params: [],
    row: [{ name: "id", sql: "UInt32", ts: "number" }],
  };
  const state = (sql: string) => ({
    tables: [{ name: "a", engine: "Memory", columns: [], sql }],
    views,
    limitations: [],
    adapted: [],
    contracts: new Map<string, Contract>([
      ["fixed.sql", sql === "a" ? invalid : valid],
      ["invalid.sql", invalid],
      ["dynamic.sql", { ...valid, dynamic: true, row: [] }],
      ["stable.sql", valid],
    ]),
  });
  const report = compare("history", state("a"), state("b"));
  expect(report.views.map((v) => v.name)).toEqual(["one", "three", "two"]);
  expect(report.contracts.map((c) => c.status)).toEqual([
    "fixed",
    "invalid",
    "indeterminate",
    "unchanged",
  ]);
});
