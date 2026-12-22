import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import * as Effect from "effect/Effect";

export type Target = {
  readonly pid: number;
  /** The group we share with the command, and who was in it before. */
  readonly shared?: Group;
};
type Group = {
  /** Unknown if `ps` does not work here. Then only the command is stopped. */
  readonly id: number | undefined;
  readonly before: readonly number[];
};
export type Process = { pid: number; parent: number; group: number };

const send = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};

/** Every live process, or nothing if `ps` did not finish. */
function processes(): Process[] | undefined {
  const { status, stdout } = spawnSync(
    "ps",
    ["-A", "-o", "pid=,ppid=,pgid=,stat="],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  if (status !== 0) return undefined;
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, , , state]) => !state?.startsWith("Z"))
    .map(([pid, parent, group]) => ({
      pid: Number(pid),
      parent: Number(parent),
      group: Number(group),
    }));
}

/**
 * What the command left in a group that is not its own. A shell script or a
 * pipeline can share that group too, so this takes only the command itself and
 * newer processes whose ancestors in the group are all gone.
 */
export function leftovers(
  all: readonly Process[],
  pid: number,
  { id, before }: Group,
) {
  const group = new Map(
    all.filter((p) => p.group === id).map((p) => [p.pid, p]),
  );
  const ours = (p: Process): boolean => {
    if (p.pid === pid) return true;
    if (before.includes(p.pid)) return false;
    const parent = group.get(p.parent);
    return !parent || ours(parent);
  };
  return [...group.values()].filter(ours).map((p) => p.pid);
}

const alive = ({ pid, shared }: Target) => {
  if (!shared) return send(-pid, 0) ? [-pid] : [];
  if (shared.id === undefined) return send(pid, 0) ? [pid] : [];
  const all = processes();
  return all && leftovers(all, pid, shared);
};

/**
 * Ask a command and everything it started to stop. Kill what is left after
 * five seconds.
 */
export const terminate = Effect.fn("Child.terminate")(function* (
  target: Target,
) {
  const asked = new Set<number>();
  for (let i = 0; i < 50; i++) {
    const left = alive(target);
    if (left?.length === 0) return;
    for (const pid of left ?? [])
      if (!asked.has(pid)) {
        asked.add(pid);
        send(pid, "SIGTERM");
      }
    yield* Effect.sleep("100 millis");
  }
  for (const pid of alive(target) ?? []) send(pid, "SIGKILL");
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
  const before = terminal ? processes() : undefined;
  const id = before?.find((p) => p.pid === process.pid)?.group;
  const child = spawn(file, args, {
    env,
    stdio: "inherit",
    detached: !terminal,
  });
  const { pid } = child;
  const target: Target | undefined =
    pid === undefined
      ? undefined
      : terminal
        ? {
            pid,
            shared: {
              id,
              before: (before ?? [])
                .filter((p) => p.group === id)
                .map((p) => p.pid),
            },
          }
        : { pid };
  const direct = pid === undefined ? 0 : terminal ? pid : -pid;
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
  child.once("exit", (value, signal) =>
    finish(value ?? 128 + (signal ? constants.signals[signal] : 0)),
  );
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
    /** Stops what the command started and left behind. */
    cleaned: target ? terminate(target) : Effect.void,
    signal(signal: NodeJS.Signals) {
      if (!target || code !== undefined) return;
      // A second signal means that the first one was not enough.
      if (signalled) return void send(direct, "SIGKILL");
      signalled = true;
      if (!(terminal && signal === "SIGINT")) send(direct, signal);
      setTimeout(() => {
        if (code === undefined) send(direct, "SIGKILL");
      }, grace).unref();
    },
  };
}
