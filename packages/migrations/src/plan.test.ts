import { Result, Schema } from "effect";
import { expect, test, prop } from "@effect/vitest";
import {
  correction,
  pinned,
  plan,
  rejectedCollection,
  statedBy,
  UnresolvedAttempt,
  type Event,
} from "./plan.ts";

const step = {
  path: "001/a.sql",
  digest: "v1",
  sql: "INSERT INTO t VALUES (1)",
};
const next = { ...step, path: "001/b.sql" };
const start: Event = {
  path: step.path,
  digest: step.digest,
  attempt: "a",
  phase: "started",
};
const success: Event = { ...start, phase: "succeeded" };

test("resume only after an acknowledged prefix, regardless of event read order", () => {
  expect(Result.getOrThrow(plan([step, next], [success, start]))).toEqual([
    next,
  ]);
});
test("a lost acknowledgement, unknown or conflicting attempts block replay", () => {
  for (const events of [
    [start],
    [start, { ...start, phase: "unknown" }],
    [start, { ...success, attempt: "b" }],
    [start, success, success],
  ] as Event[][]) {
    expect(Result.flip(plan([step], events))).toEqual(
      Result.succeed(new UnresolvedAttempt({ path: step.path, attempt: "a" })),
    );
  }
});
test("edited, missing and reordered migration history blocks apply", () => {
  for (const source of [[], [{ ...step, digest: "edited" }], [next, step]])
    expect(Result.isFailure(plan(source, [start, success]))).toBe(true);
});

prop(
  "any acknowledged prefix leaves exactly the remaining steps",
  [Schema.Array(Schema.Boolean)],
  ([order]) => {
    const steps = Array.from({ length: order.length + 1 }, (_, i) => ({
      ...step,
      path: String(i).padStart(8, "0") + "/step.sql",
    }));
    const history = order.flatMap((reverse, i) => {
      const id = { path: steps[i]!.path, attempt: String(i) };
      const pair = [
        { ...start, ...id },
        { ...success, ...id },
      ];
      return reverse ? pair.reverse() : pair;
    });
    expect(Result.getOrThrow(plan(steps, history.reverse()))).toEqual(
      steps.slice(order.length),
    );
  },
);

test("orders statement 10 after statement 9 and blocks edits to the remaining file", () => {
  const steps = Array.from({ length: 12 }, (_, i) => ({
    ...step,
    path: "001/migration.sql#" + String(i + 1).padStart(8, "0"),
  }));
  const history = steps
    .slice(0, 10)
    .flatMap(({ path }) => [
      { ...success, path },
      { ...start, path },
    ])
    .reverse();
  expect(Result.getOrThrow(plan(steps, history))).toEqual(steps.slice(10));
  expect(
    Result.isFailure(
      plan(
        steps.map((s) => ({ ...s, digest: "edited" })),
        history,
      ),
    ),
  ).toBe(true);
});

test("adoption acknowledges a whole baseline and rejects conflicting evidence", () => {
  const path = "20261218090000_adopt";
  const baseline = [1, 2].map((i) => ({
    ...step,
    path: path + "/migration.sql#" + i,
  }));
  const recorded: Event = { ...start, path, phase: "adopted" };
  const later = { ...next, path: "20261218100000_more/migration.sql" };
  expect(Result.getOrThrow(plan([...baseline, later], [recorded]))).toEqual([
    later,
  ]);
  // The row of a first run can arrive after a second one has recorded the same.
  const ids = { ...recorded, table_ids: '[["t","a"]]' };
  expect(
    Result.getOrThrow(
      plan([...baseline, later], [ids, { ...ids, attempt: "again" }]),
    ),
  ).toEqual([later]);
  for (const events of [
    [recorded, ids],
    [ids, { ...ids, table_ids: '[["t","b"]]' }],
    [recorded, { ...recorded, digest: "changed" }],
    [recorded, { ...recorded, path: "20261218090001_adopt" }],
    [recorded, recorded, { ...recorded, phase: "started" as const }],
    [recorded, { ...start, path: baseline[0]!.path }],
    [{ ...recorded, digest: "changed" }],
  ])
    expect(Result.isFailure(plan(baseline, events))).toBe(true);
  expect(Result.isFailure(plan([later, ...baseline], [recorded]))).toBe(true);
  expect(Result.isFailure(plan([], [recorded]))).toBe(true);
});

test("the record of a command can arrive after migrate resolve", () => {
  const verified: Event = { ...start, phase: "verified" };
  const unknown: Event = { ...start, phase: "unknown" };
  const confirmed: Event = { ...start, phase: "confirmed" };
  const failed: Event = { ...start, phase: "failed" };
  for (const events of [
    [success, verified, start],
    [success, unknown, verified, start],
    [verified, verified, start],
    [confirmed, confirmed, unknown, verified, start],
  ])
    expect(Result.getOrThrow(plan([step, next], events))).toEqual([next]);
  for (const events of [
    [failed, failed, start],
    [failed, unknown, failed, start],
  ])
    expect(Result.getOrThrow(plan([step, next], events))).toEqual([step, next]);
  for (const events of [
    [start, verified, failed],
    [start, start, verified],
    [start, confirmed],
    [unknown, unknown, verified, start],
    [verified, success],
    [start, { ...verified, table_ids: "a" }, { ...success, table_ids: "b" }],
    [start, verified, { ...success, attempt: "b" }],
  ])
    expect(Result.isFailure(plan([step], events))).toBe(true);
});

test("only a complete rejection may be retried and never masks an uncertain attempt", () => {
  const failed: Event = { ...start, phase: "failed" };
  expect(Result.getOrThrow(plan([step, next], [failed, start]))).toEqual([
    step,
    next,
  ]);
  const unknown: Event = { ...start, phase: "unknown" };
  expect(Result.getOrThrow(plan([step], [unknown, failed, start]))).toEqual([
    step,
  ]);
  for (const events of [
    [unknown, failed],
    [start, unknown, failed, success],
    [start, unknown, { ...failed, digest: "other" }],
  ])
    expect(Result.isFailure(plan([step], events))).toBe(true);
  const retry = { ...start, attempt: "retry" };
  expect(Result.isFailure(plan([step], [failed]))).toBe(true);
  expect(Result.isFailure(plan([step], [failed, start, retry]))).toBe(true);
  expect(Result.isFailure(plan([step], [failed, start, success]))).toBe(true);
  expect(
    Result.getOrThrow(
      plan([step], [failed, start, retry, { ...retry, phase: "succeeded" }]),
    ),
  ).toEqual([]);
});

test("rejected attempts release the checksum only until a statement succeeds", () => {
  const rejected: Event = { ...start, phase: "failed" };
  const edited = { ...step, digest: "edited" };
  expect(Result.getOrThrow(plan([edited], [start, rejected]))).toEqual([
    edited,
  ]);
  expect(
    Result.isFailure(
      plan([edited], [start, { ...rejected, digest: "different" }]),
    ),
  ).toBe(true);
  const first = { ...step, path: "001/migration.sql#00000001" };
  const second = { ...step, path: "001/migration.sql#00000002" };
  const evidence = [start, success]
    .map((e) => ({ ...e, path: first.path }))
    .concat(
      [start, rejected].map((e) => ({ ...e, attempt: "b", path: second.path })),
    );
  expect(
    Result.isFailure(
      plan(
        [first, second].map((s) => ({ ...s, digest: "new" })),
        evidence,
      ),
    ),
  ).toBe(true);
});

test("identity acknowledgements follow applied history and cannot complete an attempt", () => {
  const first: Event = {
    ...success,
    phase: "identity",
    attempt: "1:a",
    table_ids: '[["events","c14dadf2-04af-4c0c-8675-7814e2117464"]]',
  };
  const second = { ...first, attempt: "2:b" };
  expect(
    Result.getOrThrow(plan([step, next], [second, success, first, start])),
  ).toEqual([next]);
  for (const events of [
    [first],
    [start, first],
    [start, success, second],
    [start, success, first, first],
    [start, success, { ...first, digest: "other" }],
  ])
    expect(Result.isFailure(plan([step], events))).toBe(true);
});

test("pins a migration's files only once a statement has run", () => {
  const event = { path: "a#1", digest: "d", attempt: "1" };
  expect(pinned([{ ...event, phase: "failed" }], "d")).toBe(false);
  expect(pinned([{ ...event, phase: "succeeded" }], "other")).toBe(false);
  expect(pinned([{ ...event, phase: "succeeded" }], "d")).toBe(true);
  expect(pinned([{ ...event, phase: "verified" }], "d")).toBe(true);
  // An unreadable journal is not proof that nothing ran.
  expect(correction(false)).toBe("Correct the migration or the target");
  expect(correction(true)).toMatch(/files cannot change/);
  expect(correction(undefined)).toMatch(/only if none of its statements ran/);
});

const denied = (grant: string, code = "497") => ({
  reason: "ACCESS_DENIED",
  cause: Object.assign(
    new Error(
      `u: Not enough privileges. To execute this query, it's necessary to have the grant ${grant}. `,
    ),
    { code },
  ),
});
test.each([
  [denied("NAMED COLLECTION ON lc"), "lc", "NAMED COLLECTION ON lc"],
  [denied("NAMED COLLECTION ON `my-lc`"), "my-lc", "NAMED COLLECTION ON my-lc"],
  // One that a view behind the source uses.
  [denied("NAMED COLLECTION ON other"), "lc", undefined],
  [denied("NAMED COLLECTION ON lc2"), "lc", undefined],
  [denied("NAMED COLLECTION ON lc"), undefined, undefined],
  [denied("NAMED COLLECTION ON lc", "1"), "lc", undefined],
  [denied("SELECT ON lc"), "lc", undefined],
] as const)(
  "reads a missing grant on a collection %#",
  (error, name, grant) => {
    expect(rejectedCollection(error, name)).toBe(grant);
  },
);

test("only --repaired leaves the UUID with an attempt that has a version", () => {
  const table_ids = '[["events","00000000-0000-4000-8000-000000000001"]]';
  const verified = (attempt: string, ids?: string): Event => ({
    ...start,
    attempt,
    phase: "verified",
    ...(ids && { table_ids: ids }),
  });
  const stated = (event: Event) => statedBy([event]).size;
  expect(stated(verified("a:v4:b", table_ids))).toBe(1);
  expect(stated(verified("a:v4:b"))).toBe(0);
  expect(stated(verified("a:b", table_ids))).toBe(0);
  // The plan reads the row like any other.
  const events = (["started", "unknown"] as const).map((phase) => ({
    ...start,
    attempt: "a:v4:b",
    phase,
  }));
  expect(
    Result.getOrThrow(plan([step], [...events, verified("a:v4:b", table_ids)])),
  ).toEqual([]);
});
test("rows of a wait never block, also if one is missing or late", () => {
  const wait = { ...start, attempt: "ready-1", digest: "earlier" };
  const end: Event = { ...wait, phase: "failed" };
  for (const rows of [[wait], [end], [wait, end]] as Event[][]) {
    expect(plan([step], rows)).toEqual(Result.succeed([step]));
    for (const history of [
      [...rows, start, success],
      [start, success, ...rows],
    ])
      expect(plan([step, next], history)).toEqual(Result.succeed([next]));
    // It does not hide an attempt that is open.
    expect(Result.flip(plan([step], [...rows, start]))).toEqual(
      Result.succeed(new UnresolvedAttempt({ path: step.path, attempt: "a" })),
    );
  }
});
