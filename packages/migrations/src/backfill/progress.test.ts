import { test, expect } from "vitest";
import { reduceBatches, timing, type Detail } from "./progress.ts";
import { progress, unfinished } from "../backfill.ts";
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
    { ...check, attempt: "c2", digest: "other" },
    { ...check, attempt: "a" },
    { ...check, attempt: "c2", phase: "started" as const },
    done,
    { ...done, attempt: "b" },
    { ...start, attempt: "b" },
    { ...start, path: "0" },
    { ...check, attempt: "final", path: "verified" },
    { ...start, digest: "other" },
  ])
    expect(reduce(start, done, check, row).state).toBe("blocked");
});
test("needs one time zone for a job that follows the server", () => {
  // The row has the attempt of an insert, and counts as long as that does.
  const zone: Event = {
    ...start,
    path: "v2/zone/Asia/Tokyo",
    phase: "accepted",
  };
  const other: Event = { ...zone, path: "v2/zone/UTC" };
  const failed: Event = { ...start, phase: "failed" };
  const unknown: Event = { ...start, phase: "unknown" };
  const follow = (...rows: Event[]) =>
    reduceBatches(rows, start.digest, batches, true);
  expect(follow()).toMatchObject({ state: "pending", zone: undefined });
  for (const rows of [
    // Nothing was sent, or nothing was written.
    [zone],
    [failed, zone, start],
    [start, zone, unknown, failed],
  ]) {
    expect(follow(...rows)).toMatchObject({ state: "paused", zone: undefined });
    // So another schema, other files and another zone are fine too.
    expect(reduceBatches(rows, "new:id:new", batches, true).state).toBe(
      "paused",
    );
    const next = [other, start, done].map((e) => ({ ...e, attempt: "b" }));
    expect(follow(...rows, ...next)).toMatchObject({
      state: "paused",
      zone: "UTC",
    });
  }
  for (const [state, ...rows] of [
    ["blocked", zone, start],
    ["blocked", zone, start, unknown],
    ["paused", zone, start, done],
    ["paused", done, zone, zone, start],
  ] as const)
    expect(follow(...rows)).toMatchObject({ state, zone: "Asia/Tokyo" });
  const second = [other, start, done].map((e) => ({
    ...e,
    attempt: "b",
    path: e.path.replace("insert/1", "insert/0"),
  }));
  for (const rows of [
    [zone, other, start, done],
    [zone, start, done, ...second],
    [start],
    [start, done],
    // The zone of another attempt says nothing about this insert.
    [{ ...zone, attempt: "z" }, start, done],
    [{ ...zone, phase: "started" } as const, start, done],
    // Only a zone can share the attempt of an insert, and only of an insert.
    [zone, start, done, { ...check, attempt: "a" }],
    [zone, start, done, { ...check, attempt: "c" }, { ...zone, attempt: "c" }],
  ])
    expect(follow(...rows)).toMatchObject({
      state: "blocked",
      zone: undefined,
    });
  // A job with a time zone of its own never writes the row.
  expect(reduce(zone, start, done).state).toBe("blocked");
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
  // Two runs can verify the job again at the same time.
  rows.push({ ...rows.at(-1)!, attempt: "next2" });
  expect(replay("job:id:new").state).toBe("verified");
  rows.push(rows.at(-1)!);
  expect(replay("job:id:new").state).toBe("blocked");
});
test("needs verification once every batch is checked and the schema changed", () => {
  const again: Event = {
    attempt: "next",
    path: "reverified/job:id:new",
    digest: "job:id:new",
    phase: "verified",
  };
  const only = [batches[1]!];
  const rows = [start, done, check].map((e) => ({
    ...e,
    path: e.path.replace("1", "0"),
  }));
  const state = (events: Event[], digest: string, all = only) =>
    reduceBatches(events, digest, all).state;
  expect(state(rows, start.digest)).toBe("paused");
  expect(state(rows, "job:id:new")).toBe("needs verification");
  expect(state(rows, "job:changed:new")).toBe("blocked");
  // Another batch is missing, or this one has not passed its check.
  expect(state(rows, "job:id:new", batches)).toBe("blocked");
  expect(state(rows.slice(0, 2), "job:id:new")).toBe("blocked");
  expect(state([], "job:id:new", [])).toBe("pending");
  const verified = [...rows, again];
  expect(state(verified, "job:id:new")).toBe("verified");
  expect(state(verified, "job:id:newer")).toBe("needs verification");
  // Nothing has compared the whole range with the first schema.
  expect(state(verified, start.digest)).toBe("paused");
  expect(state(verified, "job:id:new", batches)).toBe("blocked");
  const named = verified.map((e) => ({ ...e, path: "job/" + e.path }));
  expect(unfinished(named)).toEqual([]);
  expect(unfinished(named.slice(0, 3))).toEqual(["job"]);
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
  // A rejected batch wrote nothing, so the next run starts afresh.
  const rejected: Event[] = [start, { ...start, phase: "failed" }];
  expect(reduceBatches(rejected, start.digest, batches).state).toBe("paused");
  expect(reduceBatches(rejected, "job:id:new", batches).state).toBe("paused");
  const again = { ...start, attempt: "again", digest: "job:id:new" };
  expect(
    reduceBatches(
      [...rejected, again, { ...again, phase: "succeeded" }],
      "job:id:new",
      batches,
    ).state,
  ).toBe("paused");
});

test("does not call a job finished while its journal shows another run", () => {
  for (const [insert, check] of [
    ["job/", undefined],
    ["job/v2/insert/", "job/v2/check/"],
  ] as const) {
    const row = (
      path: string,
      attempt: string,
      phase: Event["phase"],
      digest = start.digest,
    ): Event => ({ path, attempt, phase, digest });
    const batch = (index: number, attempt = "a" + index) => [
      row(insert + index, attempt, "started"),
      row(insert + index, attempt, "succeeded"),
      ...(check ? [row(check + index, "c" + attempt, "verified")] : []),
    ];
    const verified = row("job/verified", "end", "verified");
    const done = [...batch(0), ...batch(1), verified];
    const finished = (events: Event[]) => !unfinished(events).length;
    expect(finished(done)).toBe(true);
    const other = (phase: Event["phase"]) => row(insert + 1, "other", phase);
    expect(finished([...done, other("started")])).toBe(false);
    expect(finished([...done, other("started"), other("succeeded")])).toBe(
      false,
    );
    // It sent nothing.
    expect(finished([...done, other("started"), other("failed")])).toBe(true);
    // The verified row of another run arrives first.
    expect(finished([...batch(0), other("started"), verified])).toBe(false);
    expect(finished([...batch(1), verified])).toBe(false);
    // Two runs can check and finish the job at the same time.
    const twice = [
      ...done,
      { ...verified, attempt: "end2" },
      ...(check ? [row(check + 1, "c2", "verified")] : []),
    ];
    expect(finished(twice)).toBe(true);
    // An open, repeated or conflicting row still counts.
    for (const extra of [
      other("started"),
      other("succeeded"),
      { ...verified, attempt: "end3", digest: "job:id:other" },
      { ...verified, attempt: "end3", phase: "started" as const },
      verified,
    ])
      expect(finished([...twice, extra])).toBe(false);
    expect(finished([...twice, other("started"), other("succeeded")])).toBe(
      false,
    );
    expect(
      finished([
        ...done,
        row("job/reverified/job:id:new", "r", "verified", "job:id:new"),
      ]),
    ).toBe(true);
  }
});

test("ignores rejected batches that a recreated job does not have", () => {
  const row = (path: string, phase: Event["phase"], digest: string): Event => ({
    path,
    phase,
    attempt: path + digest,
    digest,
  });
  const rejected = (path: string) => [
    row(path, "started", "old:id:s"),
    row(path, "failed", "old:id:s"),
  ];
  const done = (version: 1 | 2) =>
    [0, 1].flatMap((i) => {
      const path = version === 1 ? String(i) : "v2/insert/" + i;
      return [
        row(path, "started", "job:id:s"),
        row(path, "succeeded", "job:id:s"),
        ...(version === 2
          ? [row("v2/check/" + i, "verified", "job:id:s")]
          : []),
      ];
    });
  const verified = row("verified", "verified", "job:id:s");
  const inJob = (events: Event[]) =>
    events.map((e) => ({ ...e, path: "job/" + e.path }));
  for (const old of [
    ["0", "1", "2"].flatMap(rejected),
    ["0", "1", "2"].flatMap((i) => rejected("v2/insert/" + i)),
  ]) {
    expect(reduceBatches(old, "job:id:s", batches).state).toBe("paused");
    expect(unfinished(inJob(old))).toEqual(["job"]);
    const second = [...old, ...done(2), verified];
    expect(reduceBatches(second, "job:id:s", batches).state).toBe("verified");
    const first = [...old, ...done(1), verified];
    expect(progress(first, "job:id:s", 2).state).toBe("verified");
    for (const events of [first, second])
      expect(unfinished(inJob(events))).toEqual([]);
  }
});
