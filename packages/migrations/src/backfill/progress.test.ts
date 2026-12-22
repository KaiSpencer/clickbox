import { test, expect } from "vitest";
import { reduceBatches, timing, unfinished, type Detail } from "./progress.ts";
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
test("needs one time zone for a job that follows the server", () => {
  const zone: Event = {
    ...start,
    attempt: "z",
    path: "v2/zone/Asia/Tokyo",
    phase: "accepted",
  };
  const other: Event = { ...zone, attempt: "y", path: "v2/zone/UTC" };
  const follow = (...rows: Event[]) =>
    reduceBatches(rows, start.digest, batches, true);
  expect(follow()).toMatchObject({ state: "pending", zone: undefined });
  expect(follow(zone)).toMatchObject({ state: "paused", zone: "Asia/Tokyo" });
  expect(follow({ ...zone, attempt: "y" }, start, done, zone)).toMatchObject({
    state: "paused",
    zone: "Asia/Tokyo",
  });
  for (const rows of [
    [zone, other],
    [start, done],
    [{ ...zone, phase: "started" } as const],
  ])
    expect(follow(...rows).state).toBe("blocked");
  // A job with a time zone of its own never writes the row.
  expect(reduce(zone).state).toBe("blocked");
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

test("lists every started job until its final verification", () => {
  const row = (path: string, phase: Event["phase"], attempt = path): Event => ({
    path,
    phase,
    attempt,
    digest: start.digest,
  });
  // Version 1 names a batch by its index. Version 2 checks each batch too.
  for (const [write, checks] of [
    ["0", []],
    ["v2/insert/0", [row("job/v2/check/0", "verified")]],
  ] as const) {
    const started = row("job/" + write, "started");
    const states: Event[][] = [
      [started],
      [started, row("job/" + write, "succeeded"), ...checks],
      [started, row("job/" + write, "failed")],
    ];
    for (const events of states) expect(unfinished(events)).toEqual(["job"]);
    // A schema change afterwards only needs another verification.
    expect(
      unfinished([...states[1]!, row("job/verified", "verified")]),
    ).toEqual([]);
  }
  expect(unfinished([row("job.pause", "pause")])).toEqual([]);
  // The rejected batch keeps the old schema, so a change strands the job.
  const rejected: Event[] = [start, { ...start, phase: "failed" }];
  expect(reduceBatches(rejected, start.digest, batches).state).toBe("paused");
  expect(reduceBatches(rejected, "job:id:new", batches).state).toBe("blocked");
});
