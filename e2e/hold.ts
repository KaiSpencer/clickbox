import { spawn } from "node:child_process";
import { Effect } from "effect";
import { cli } from "./fixtures.ts";
import { proxy } from "./proxy.ts";

export const STARTED = /"phase":"started"/;

// The CLI in a process of its own. Commands in this one never overlap.
export const start = (
  p: { cwd: string; migrations: string },
  url: string,
  args: readonly string[],
  // To parse the output, leave out stderr: it can have a warning about the server.
  only?: "stdout",
) => {
  const child = spawn(process.execPath, [cli, ...args, p.migrations], {
    cwd: p.cwd,
    env: { ...process.env, CLICKBOX_URL: url },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  // Read stderr in any case, because a full pipe would block the process.
  child.stderr.on("data", (chunk) => {
    if (!only) output += chunk;
  });
  return new Promise<string>((done) => child.on("close", () => done(output)));
};
export type At = (sql: string, started: boolean) => boolean;
// Holds the requests that match, for each matcher until that one is released.
// A matcher knows whether a start came through before.
export const holdAt = Effect.fn("Fixture.holdAt")(function* (
  url: string,
  matchers: readonly At[],
) {
  const points = matchers.map(() => {
    const gate = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    return { gate, arrived };
  });
  let started = false;
  const slow = yield* proxy(url, {
    rules: matchers.map((match, i) => ({
      match: ({ sql }) => {
        const hit = match(sql, started);
        // The rules of one request run in order, and the last one ends it.
        if (hit || i === matchers.length - 1) started ||= STARTED.test(sql);
        return hit;
      },
      fault: {
        holdRequest: () => {
          points[i]!.arrived.resolve();
          return points[i]!.gate.promise;
        },
      },
    })),
  });
  return {
    ...slow,
    points: points.map(({ gate, arrived }) => ({
      release: () => gate.resolve(),
      waiting: Effect.promise(() => arrived.promise),
    })),
  };
});
export const hold = (url: string, match: At) =>
  Effect.map(holdAt(url, [match]), ({ points, ...slow }) => ({
    ...slow,
    ...points[0]!,
  }));
