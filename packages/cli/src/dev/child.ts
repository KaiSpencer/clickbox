import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import * as Effect from "effect/Effect";

export type Target = {
  readonly pid: number;
  /** Set if the command shares our group. Its processes inherit the mark. */
  readonly shared?: Shared;
};
type Shared = {
  /** Unknown if `ps` does not work here. Then only the command is stopped. */
  readonly group: number | undefined;
  readonly mark: string;
};
export type Process = { pid: number; parent: number; group: number };

const variable = "CLICKBOX_DEV_PROCESS";

const send = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};

const ps = (...args: string[]) => {
  const { status, stdout } = spawnSync("ps", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return status === 0 ? stdout.trim().split("\n") : undefined;
};
/** Every live process, or nothing if `ps` did not finish. */
const processes = (): Process[] | undefined =>
  ps("-A", "-o", "pid=,ppid=,pgid=,stat=")
    ?.map((line) => line.trim().split(/\s+/))
    .filter(([, , , state]) => !state?.startsWith("Z"))
    .map(([pid, parent, group]) => ({
      pid: Number(pid),
      parent: Number(parent),
      group: Number(group),
    }));

/**
 * Whether we may read the terminal. The system suspends a background job that
 * tries, such as `clickbox dev &`.
 */
export function readsTerminal() {
  if (!process.stdin.isTTY) return false;
  const line = ps("-o", "pgid=,tpgid=", "-p", String(process.pid))?.[0];
  const [group, foreground] = line?.trim().split(/\s+/) ?? [];
  return group !== undefined && group === foreground;
}

/** The environment a process started with. macOS hides it for its own tools. */
function environment(pid: number) {
  if (process.platform !== "linux")
    return ps("-E", "-ww", "-o", "command=", "-p", String(pid))?.join("\n");
  try {
    return readFileSync("/proc/" + pid + "/environ", "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The processes of a command in a group that it shares with others, such as a
 * surrounding script. Position alone proves nothing there, so this takes only
 * the command, marked processes, and whatever descends from those.
 */
export function family(
  all: readonly Process[],
  group: number,
  known: (pid: number) => boolean,
) {
  const members = new Map(
    all.filter((p) => p.group === group).map((p) => [p.pid, p]),
  );
  const ours = ({ pid, parent }: Process): boolean => {
    if (known(pid)) return true;
    const above = members.get(parent);
    return above !== undefined && ours(above);
  };
  return [...members.values()].filter(ours).map((p) => p.pid);
}

/** Finds the live processes of a command. It remembers those it has seen. */
function finder({ pid, shared }: Target) {
  if (!shared) return () => (send(-pid, 0) ? [-pid] : []);
  const { group, mark } = shared;
  if (group === undefined) return () => (send(pid, 0) ? [pid] : []);
  const seen = new Set([pid]);
  const strangers = new Set<number>();
  return () => {
    const all = processes();
    const found =
      all &&
      family(all, group, (candidate) => {
        if (seen.has(candidate)) return true;
        if (strangers.has(candidate)) return false;
        const marked = environment(candidate)?.includes(variable + "=" + mark);
        if (!marked) strangers.add(candidate);
        return !!marked;
      });
    for (const candidate of found ?? []) seen.add(candidate);
    return found;
  };
}

const stop = Effect.fn("Child.stop")(function* (
  find: () => number[] | undefined,
) {
  const asked = new Set<number>();
  for (let i = 0; i < 50; i++) {
    const left = find();
    if (left?.length === 0) return;
    for (const pid of left ?? [])
      if (!asked.has(pid)) {
        asked.add(pid);
        send(pid, "SIGTERM");
      }
    yield* Effect.sleep("100 millis");
  }
  for (const pid of find() ?? []) send(pid, "SIGKILL");
});
/**
 * macOS shows no mark on its own tools. An orphan like that may be a leftover,
 * or belong to a surrounding script, so name it instead of killing it.
 */
function reportUnknown(group: number, before: readonly number[]) {
  const all = processes() ?? [];
  const members = new Set(
    all.filter((p) => p.group === group).map((p) => p.pid),
  );
  for (const { pid, parent } of all) {
    if (!members.has(pid) || members.has(parent) || before.includes(pid))
      continue;
    const command = environment(pid);
    if (command && !/ [A-Za-z_]+=/.test(command))
      console.error(
        `clickbox: Process ${pid} (${command}) may be left over from the command.`,
      );
  }
}

/**
 * Ask a command and everything it started to stop. Kill what is left after
 * five seconds.
 */
export const terminate = (target: Target) => stop(finder(target));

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
  const mark = randomUUID();
  const existing = terminal ? (processes() ?? []) : [];
  const group = existing.find((p) => p.pid === process.pid)?.group;
  const child = spawn(file, args, {
    env: { ...env, [variable]: mark },
    stdio: "inherit",
    detached: !terminal,
  });
  const { pid } = child;
  const target: Target | undefined =
    pid === undefined
      ? undefined
      : { pid, ...(terminal && { shared: { group, mark } }) };
  const find = target && finder(target);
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
    cleaned: Effect.gen(function* () {
      if (find) yield* stop(find);
      if (group !== undefined && process.platform === "darwin")
        reportUnknown(
          group,
          existing.map((p) => p.pid),
        );
    }),
    signal(signal: NodeJS.Signals) {
      if (!target || code !== undefined) return;
      // A second signal means that the first one was not enough.
      if (signalled) return void send(direct, "SIGKILL");
      signalled = true;
      // Remember its processes while they still have their parents.
      if (terminal) find?.();
      if (!(terminal && signal === "SIGINT")) send(direct, signal);
      setTimeout(() => {
        if (code === undefined) send(direct, "SIGKILL");
      }, grace).unref();
    },
  };
}
