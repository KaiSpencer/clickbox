import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProbeQuery, ProbeTable } from "./performance.ts";

export type ProbeRequest =
  | { tables: readonly ProbeTable[]; joinUseNulls: boolean }
  | { id: number; queries: ProbeQuery[] };
export interface ProbeResponse {
  id: number;
  plans: unknown[];
}

// Includes starting the process and creating every table on first use.
const patience = 30_000;

// Plans queries in a child process, for one schema at a time. Every failure
// means "no plans". A schema whose process failed is not tried again.
export function createProber(
  entry = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./probe.ts" : "./probe.js",
      import.meta.url,
    ),
  ),
  timeout = patience,
) {
  type Probe = {
    schema: string;
    child?: ChildProcess;
    waiting: Map<number, (plans?: unknown[]) => void>;
  };
  let probe: Probe | undefined;
  const failed = new Set<string>();
  const running = new Set<Promise<void>>();
  let next = 0;
  function stop(target: Probe) {
    const { child, waiting } = target;
    target.child = undefined;
    for (const resolve of waiting.values()) resolve();
    waiting.clear();
    if (!child) return;
    if (child.connected) child.disconnect();
    // chDB blocks the child while it works, so it may not notice.
    const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
    child.once("exit", () => clearTimeout(timer));
  }
  function fail(target: Probe) {
    // Without a child, it was stopped on purpose or has failed already.
    if (target.child) failed.add(target.schema);
    stop(target);
  }
  function start(
    schema: string,
    tables: readonly ProbeTable[],
    joinUseNulls: boolean,
  ) {
    const started: Probe = { schema, waiting: new Map() };
    probe = started;
    // A killed child cannot remove chDB's files, so they go in a directory
    // that this process removes. The child does so if this process crashed.
    let directory: string | undefined;
    const clean = () => {
      try {
        if (directory) rmSync(directory, { recursive: true, force: true });
      } catch {
        // Files left in the temporary directory do no harm.
      }
    };
    try {
      directory = mkdtempSync(join(tmpdir(), "clickbox-notes-"));
      const child = fork(entry, [directory], {
        execArgv: [],
        env: {
          ...process.env,
          TMPDIR: directory,
          TEMP: directory,
          TMP: directory,
        },
        // The language server speaks its protocol on stdout.
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      started.child = child;
      // A process that never started reports an error and no exit.
      const ended = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.once("error", () => {
          if (child.pid === undefined) resolve();
        });
      }).then(clean);
      running.add(ended);
      void ended.then(() => running.delete(ended));
      child.on("error", () => fail(started));
      child.on("exit", () => fail(started));
      child.on("message", ({ id, plans }: ProbeResponse) => {
        started.waiting.get(id)?.(plans);
        started.waiting.delete(id);
      });
      child.send({ tables, joinUseNulls } satisfies ProbeRequest);
    } catch {
      if (!started.child) clean();
      failed.add(schema);
      stop(started);
    }
    return started;
  }
  return {
    open(schema: string, tables: readonly ProbeTable[], joinUseNulls: boolean) {
      if (probe?.schema === schema || failed.has(schema)) return;
      if (probe) stop(probe);
      start(schema, tables, joinUseNulls);
    },
    explain(schema: string, queries: ProbeQuery[]) {
      const target = probe;
      const child = target?.child;
      if (!target || target.schema !== schema || !child?.connected)
        return Promise.resolve(undefined);
      const id = ++next;
      return new Promise<unknown[] | undefined>((resolve) => {
        const timer = setTimeout(() => fail(target), timeout);
        target.waiting.set(id, (plans) => {
          clearTimeout(timer);
          resolve(plans);
        });
        child.send({ id, queries } satisfies ProbeRequest, (error) => {
          if (error) fail(target);
        });
      });
    },
    // Resolves when no process is left, including ones replaced earlier.
    close() {
      if (probe) stop(probe);
      probe = undefined;
      return Promise.all(running).then(() => undefined);
    },
  };
}
