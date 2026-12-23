import { expect, it } from "vitest";
import { problems } from "./merge-ready.mjs";

const range = { minimum: "26.3", testedThrough: "26.12" };
const check = (name, conclusion = "SUCCESS", status = "COMPLETED") => ({
  name,
  workflowName: "CI",
  status,
  conclusion,
});
const run = (
  version,
  conclusion = "success",
  startedAt = "2026-12-23T10:00:00Z",
) => ({
  displayTitle: "Server compatibility " + version,
  conclusion,
  startedAt,
});
const ready = {
  pull: {
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    mergeable: "MERGEABLE",
  },
  checks: [check("CI"), check("Site", "SKIPPED")],
  range,
  runs: [run("26.3"), run("26.12")],
  files: ["packages/cli/src/index.ts"],
  mainFiles: ["docs/insights.md"],
};

it("accepts a branch behind main if main changed other files", () => {
  expect(problems(ready)).toEqual([]);
});

it("needs server runs only for code that they test", () => {
  expect(problems({ ...ready, runs: [] })).toEqual([
    "ClickHouse 26.3: not run",
    "ClickHouse 26.12: not run",
  ]);
  expect(problems({ ...ready, runs: [], files: ["docs/x.md"] })).toEqual([]);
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
    { runs: [run("26.3", "failure"), run("26.12")] },
    "ClickHouse 26.3: failure",
  ],
  [
    "a failure that started after a success",
    {
      runs: [
        run("26.3"),
        run("26.3", "failure", "2026-12-23T11:00:00Z"),
        run("26.12"),
      ],
    },
    "ClickHouse 26.3: failure",
  ],
  [
    "server still running",
    { runs: [run("26.3", ""), run("26.12")] },
    "ClickHouse 26.3: still running",
  ],
  [
    "CI from elsewhere",
    { checks: [{ ...check("CI"), workflowName: undefined }] },
    "The CI check has not run on this commit",
  ],
  [
    "too many server runs",
    { runs: [...ready.runs, ...Array(98).fill(run("26.4"))] },
    "GitHub lists only the first 100 server runs",
  ],
  ["skipped CI", { checks: [check("CI", "SKIPPED")] }, "CI: skipped"],
  [
    "too many checks",
    { checks: Array(100).fill(check("CI")) },
    "GitHub lists only the first 100 checks",
  ],
])("refuses: %s", (_, change, expected) => {
  expect(problems({ ...ready, ...change })).toEqual([expected]);
});
