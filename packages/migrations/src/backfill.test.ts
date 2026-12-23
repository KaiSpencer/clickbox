import { test, expect } from "vitest";
import { progress } from "./backfill.ts";
import type { Event } from "./plan.ts";
const start: Event = {
  path: "0",
  attempt: "a",
  digest: "v1",
  phase: "started",
};
const done: Event = { ...start, phase: "succeeded" };
const verified: Event = { ...start, path: "verified", phase: "verified" };
test("computes progress independently of journal read order", () => {
  expect(progress([], "v1", 1)).toEqual({ completed: 0, state: "pending" });
  expect(progress([done, start], "v1", 1)).toEqual({
    completed: 1,
    state: "paused",
  });
  expect(progress([verified, done, start], "v1", 1)).toEqual({
    completed: 1,
    state: "verified",
  });
  // Two runs can finish the job at the same time.
  const again = { ...verified, attempt: "c" };
  expect(progress([verified, again, done, start], "v1", 1).state).toBe(
    "verified",
  );
});
test("stops on interrupted, duplicate, missing, stale or conflicting batches", () => {
  for (const events of [
    [start],
    [done],
    [verified],
    [done, start, start],
    [start, done, verified, verified],
    [start, { ...done, attempt: "b" }],
    [
      { ...start, path: "1" },
      { ...done, path: "1" },
    ],
    [start, done, { ...verified, digest: "other" }],
    [start, done, verified, { ...verified, attempt: "c", digest: "other" }],
  ])
    expect(progress(events, "v1", 1).state).toBe("blocked");
  expect(progress([verified, start, done], "v1", 2).state).toBe("blocked");
  expect(progress([start, done], "v2", 1).state).toBe("blocked");
});
test("retries a batch whose attempt ClickHouse provably rejected", () => {
  const rejected = { ...start, attempt: "r", phase: "failed" } as const;
  const retried = [{ ...start, attempt: "r" }, rejected];
  expect(progress(retried, "v1", 1)).toEqual({
    completed: 0,
    state: "pending",
  });
  expect(progress([...retried, start, done], "v1", 1).state).toBe("paused");
  // A failure recorded beside a success is not a proven rejection.
  expect(
    progress([start, done, { ...done, phase: "failed" }], "v1", 1).state,
  ).toBe("blocked");
});
