import { expect, it } from "vitest";
import range from "../compatibility.json" with { type: "json" };
import { problems } from "./merge-ready.mjs";

const check = (name, conclusion = "SUCCESS", status = "COMPLETED") => ({
  name,
  status,
  conclusion,
});
const ready = {
  pull: {
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    mergeable: "MERGEABLE",
  },
  checks: [check("CI"), check("Site", "SKIPPED")],
  servers: { [range.minimum]: "success", [range.testedThrough]: "success" },
  files: ["packages/cli/src/index.ts"],
  mainFiles: ["docs/insights.md"],
};

it("accepts a branch behind main if main changed other files", () => {
  expect(problems(ready)).toEqual([]);
});

it("needs server runs only for code that they test", () => {
  expect(problems({ ...ready, servers: {} })).toEqual([
    "ClickHouse " + range.minimum + ": not run",
    "ClickHouse " + range.testedThrough + ": not run",
  ]);
  expect(problems({ ...ready, servers: {}, files: ["docs/x.md"] })).toEqual([]);
});

it.each([
  ["merged", { pull: { ...ready.pull, state: "MERGED" } }, "It is merged"],
  ["draft", { pull: { ...ready.pull, isDraft: true } }, "It is a draft"],
  [
    "stacked",
    { pull: { ...ready.pull, baseRefName: "t3/other" } },
    "It targets t3/other, not main",
  ],
  [
    "conflict",
    { pull: { ...ready.pull, mergeable: "CONFLICTING" } },
    "It conflicts with main",
  ],
  [
    "unknown conflict",
    { pull: { ...ready.pull, mergeable: "UNKNOWN" } },
    "GitHub has not worked out yet whether it conflicts with main",
  ],
  [
    "no CI",
    { checks: [check("Tests")] },
    "The CI check has not run on this commit",
  ],
  [
    "failure",
    { checks: [check("CI"), check("Tests", "FAILURE")] },
    "Tests: failure",
  ],
  [
    "running",
    { checks: [check("CI"), check("Tests", "", "IN_PROGRESS")] },
    "Tests is still running",
  ],
  [
    "same file",
    { mainFiles: ready.files },
    "main has changed files it also changes: packages/cli/src/index.ts",
  ],
  [
    "server failure",
    { servers: { ...ready.servers, [range.minimum]: "failure" } },
    "ClickHouse " + range.minimum + ": failure",
  ],
])("refuses: %s", (_, change, expected) => {
  expect(problems({ ...ready, ...change })).toEqual([expected]);
});
