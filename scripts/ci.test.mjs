import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const jobs = new Map(
  workflow
    .slice(workflow.indexOf("\njobs:\n") + 7)
    .split(/^(?=  \w+:$)/m)
    .map((job) => [/^  (\w+):$/m.exec(job)?.[1], job]),
);

it("runs every part of a split job", () => {
  const split = [...jobs].filter(([, job]) => job.includes("--shard="));
  expect(split.map(([name]) => name)).toEqual(["e2e", "replicas"]);
  for (const [, job] of split) {
    const parts = /^ +shard: \[(.+)\]$/m.exec(job)[1].split(", ");
    expect(parts).toEqual(parts.map((_, i) => `${i + 1}/${parts.length}`));
    expect(job).toContain("--shard=${{ matrix.shard }}");
  }
});

it("merges wait for every job", () => {
  const needs = [...jobs.get("ci").matchAll(/^ {6}- (\w+)$/gm)];
  expect(needs.map(([, name]) => name).sort()).toEqual(
    [...jobs.keys()].filter((name) => name !== "ci").sort(),
  );
});
