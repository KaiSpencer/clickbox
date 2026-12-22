import { spawn } from "node:child_process";
import { constants } from "node:os";
import * as Effect from "effect/Effect";

export type Target = { readonly pid: number; readonly group: boolean };

const send = ({ pid, group }: Target, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(group ? -pid : pid, signal);
    return true;
  } catch {
    return false;
  }
};

/** Ask a process, or its whole group, to stop. Kill it after five seconds. */
export const terminate = Effect.fn("Child.terminate")(function* (
  target: Target,
) {
  send(target, "SIGTERM");
  for (let i = 0; i < 100; i++) {
    if (!send(target, 0)) return;
    yield* Effect.sleep("50 millis");
  }
  send(target, "SIGKILL");
});

const grace = 10_000;

/**
 * Start a command. In a terminal it shares our process group, so it can read
 * keys and already receives Ctrl+C from the terminal. Without one it gets its
 * own group, so that signals reach everything it started.
 */
export function start(
  [file, ...args]: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
) {
  const terminal = !!process.stdin.isTTY;
  const child = spawn(file, args, {
    env,
    stdio: "inherit",
    detached: !terminal,
  });
  const target =
    child.pid === undefined ? undefined : { pid: child.pid, group: !terminal };
  let code: number | undefined;
  const waiting = new Set<(code: number) => void>();
  const finish = (value: number) => {
    code = value;
    for (const resume of waiting) resume(value);
  };
  child.once("error", (error: NodeJS.ErrnoException) => {
    if (target) return;
    console.error("Cannot run " + file + ": " + error.message);
    finish(error.code === "ENOENT" ? 127 : 126);
  });
  child.once("exit", (value, signal) => {
    // Whatever is left of the group has lost its parent.
    if (target?.group) send(target, "SIGTERM");
    finish(value ?? 128 + (signal ? constants.signals[signal] : 0));
  });
  let signalled = false;
  return {
    target,
    /** Its exit code, or 128 plus the signal that ended it. */
    exited: Effect.callback<number>((resume) => {
      if (code !== undefined) return resume(Effect.succeed(code));
      const listener = (value: number) => resume(Effect.succeed(value));
      waiting.add(listener);
      return Effect.sync(() => waiting.delete(listener));
    }),
    signal(signal: NodeJS.Signals) {
      if (!target || code !== undefined) return;
      // A second signal means that the first one was not enough.
      if (signalled) return void send(target, "SIGKILL");
      signalled = true;
      if (!(terminal && signal === "SIGINT")) send(target, signal);
      setTimeout(() => {
        if (code === undefined) send(target, "SIGKILL");
      }, grace).unref();
    },
  };
}
