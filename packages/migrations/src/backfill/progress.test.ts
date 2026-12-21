import { test, expect } from "vitest";
import { reduceBatches, timing, type Detail } from "./progress.ts";
import type { Event } from "../plan.ts";
const batches = [
  { from: "1", to: "2" },
  { from: "2", to: "3" },
];
const start: Event = {
  path: "v2/insert/1",
  attempt: "a",
  digest: "job:id:schema",
  phase: "started",
};
const done: Event = { ...start, phase: "succeeded" };
const check: Event = {
  ...start,
  attempt: "c",
  path: "v2/check/1",
  phase: "verified",
};
const reduce = (...rows: Event[]) => reduceBatches(rows, start.digest, batches);
test("retains out-of-order checks and distinguishes writes from verification", () => {
  expect(reduce(done, start).batches[1]?.phase).toBe("acknowledged");
  expect(reduce(check, done, start)).toMatchObject({
    completed: 1,
    state: "paused",
  });
  expect(
    reduce({ ...check, phase: "failed" }, start, done).batches[1]?.phase,
  ).toBe("verification failed");
  expect(
    reduce(start, { ...start, path: "v2/insert/0", attempt: "b" }).batches.map(
      (b) => b.phase,
    ),
  ).toEqual(["uncertain", "uncertain"]);
});
test("rejects conflicting evidence, extra paths and premature gates", () => {
  for (const row of [
    check,
    done,
    { ...start, path: "0" },
    { ...check, attempt: "final", path: "verified" },
    { ...start, digest: "other" },
  ])
    expect(reduce(start, done, check, row).state).toBe("blocked");
});
test("requires a matching full-range check for each new schema and blocks changed identities", () => {
  const rows: Event[] = [
    { ...start, path: "v2/insert/0" },
    { ...done, path: "v2/insert/0" },
    { ...check, path: "v2/check/0" },
    { ...start, path: "verified", attempt: "final", phase: "verified" },
  ];
  const replay = (digest: string) => reduceBatches(rows, digest, [batches[1]!]);
  expect(replay(start.digest).state).toBe("verified");
  expect(replay("job:id:new").state).toBe("needs verification");
  expect(replay("job:changed:new").state).toBe("blocked");
  expect(replay("other:id:schema").state).toBe("blocked");
  rows.push({
    attempt: "next",
    path: "reverified/job:id:new",
    digest: "job:id:new",
    phase: "verified",
  });
  expect(replay("job:id:new").state).toBe("verified");
});
test("reports ETA only for visible work, using actual parallelism and complete estimates", () => {
  const details: Detail[] = [
    { ...batches[0]!, index: 0, phase: "verified", durationMs: 1000 },
    { ...batches[1]!, index: 1, phase: "inserting" },
  ];
  const estimates = [{ rows: "10" }, { rows: "30" }];
  expect(timing(details, estimates, true)).toEqual({
    workMs: 1000,
    etaMs: 3000,
  });
  expect(timing(details, estimates, false).etaMs).toBeNull();
  expect(timing(details, [null, estimates[1]!], true).etaMs).toBe(1000);
  expect(
    timing(
      [...details, { ...details[1]!, index: 2, phase: "verifying" }],
      undefined,
      true,
    ).etaMs,
  ).toBe(1000);
});
