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

const table = (name: string, sql = name) => ({
  name,
  engine: "MergeTree",
  columns: [] as [string, string][],
  sql,
});
const side = (
  tables: ReturnType<typeof table>[],
  limitations: { view: string; reason: "unsupported" | "undescribed" }[],
  adapted: string[] = [],
) => ({
  tables,
  views: [{ name: "mv", source: "a", destination: "b", review: [] }],
  limitations,
  adapted,
  contracts: new Map<string, Contract>(),
});

test("reports a view limitation only when the change can reach that view", () => {
  const undescribed = [{ view: "mv", reason: "undescribed" as const }];
  const unsupported = [{ view: "odd", reason: "unsupported" as const }];
  const before = [table("a"), table("x")];
  const limits = (
    after: ReturnType<typeof table>[],
    limitations: typeof undescribed | typeof unsupported,
  ) =>
    compare("history", side(before, limitations), side(after, limitations))
      .limitations;
  expect(limits(before, undescribed)).toEqual([]);
  expect(limits([table("a"), table("x", "changed")], undescribed)).toEqual([]);
  // Both sides report the same view once.
  expect(limits([table("a", "changed"), table("x")], undescribed)).toEqual([
    "Cannot describe view mv. Review its destination columns manually.",
  ]);
  expect(limits(before, unsupported)).toEqual([]);
  expect(limits([table("a"), table("x", "changed")], unsupported)).toEqual([
    "Unsupported view definition odd. Its dependencies are unknown. Review it manually.",
  ]);
});

test("compares adapted definitions against history but not against live", () => {
  const before = side([table("a", "ORDER BY id")], [], ["a"]);
  const after = side([table("a", "ORDER BY (id, day)")], [], ["a"]);
  expect(compare("history", before, after)).toMatchObject({
    objects: [{ name: "a", status: "changed", columns: [] }],
    columnsOnly: ["a"],
  });
  expect(compare("live", before, after)).toMatchObject({
    objects: [],
    columnsOnly: ["a"],
  });
});
