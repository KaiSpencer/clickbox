import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { docker } from "@clickbox/core/docker";
import * as Effect from "effect/Effect";
import { terminate, type Target } from "./child.ts";
import { acquire } from "./lock.ts";

type Owned = {
  lock?: string;
  /** Container ID. */
  container?: string;
  child?: Target;
};

/**
 * Nothing in a process runs after SIGKILL or a crash. A second process waits
 * for the end of our pipe and then stops what we leave behind.
 */
export const startGuard = (lock: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn(
        process.execPath,
        [process.argv[1]!, "dev", "__guard"],
        // In its own session, so that closing the terminal does not end it.
        { cwd: "/", detached: true, stdio: ["pipe", "ignore", "ignore"] },
      );
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.unref();
      const owns = (owned: Owned | { done: true }) =>
        void child.stdin.write(JSON.stringify(owned) + "\n");
      owns({ lock });
      return { owns, pipe: child.stdin };
    }),
    ({ owns, pipe }) =>
      Effect.callback<void>((resume) => {
        if (pipe.destroyed) return resume(Effect.void);
        pipe.once("close", () => resume(Effect.void));
        owns({ done: true });
        pipe.end();
      }),
  );

const abandoned = Effect.callback<Owned | undefined>((resume) => {
  const owned: Owned = {};
  let done = false;
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const message: Owned & { done?: boolean } = JSON.parse(line);
      if (message.done) done = true;
      else Object.assign(owned, message);
    })
    .on("close", () => resume(Effect.succeed(done ? undefined : owned)));
});

export const guard = Effect.gen(function* () {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {});
  const owned = yield* abandoned;
  if (owned?.child) yield* terminate(owned.child);
  if (!owned?.container || !owned.lock) return;
  // Another `clickbox dev` may already use the container again. It normally
  // stops the container itself, but not if it fails before it gets that far.
  for (let i = 0; i < 60; i++) {
    if (yield* acquire(owned.lock))
      return yield* docker("stop", owned.container);
    yield* Effect.sleep("1 second");
  }
}).pipe(Effect.scoped);
