import { channel } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isMainThread } from "node:worker_threads";

// Preloaded into every Node process of an E2E run by tests/perf/e2e.ts. The
// native addon is wrapped when chDB loads it, so processes that never open an
// engine do not pay for one. A killed process leaves no record.
export type ProcessRecord = {
  command: string;
  pid: number;
  wallMs: number;
  cpuMs: number;
  maxRssMiB: number;
  firstRequestMs?: number;
  requests: number;
  requestMs: number;
  sessions: number;
  openMs: number;
  closeMs: number;
  queries: number;
  queryMs: number;
  replays: number;
  replayedStatements: number;
};
const directory = process.env.CLICKBOX_PROCESS_DIR;
const ddl = /^\s*(CREATE|ALTER|RENAME|DROP)\b/i;

// "clickbox migrate apply" for CLI processes, otherwise the script name.
export function commandName(argv: readonly string[]) {
  const [, script = "", ...args] = argv;
  if (!script.endsWith("/packages/cli/dist/index.js"))
    return basename(script) || "node";
  const names = args.filter((arg) => !arg.startsWith("-"));
  return ["clickbox", ...names.slice(0, args[0] === "check" ? 1 : 2)].join(" ");
}

if (directory && isMainThread) {
  const record: ProcessRecord = {
    command: commandName(process.argv),
    pid: process.pid,
    wallMs: 0,
    cpuMs: 0,
    maxRssMiB: 0,
    requests: 0,
    requestMs: 0,
    sessions: 0,
    openMs: 0,
    closeMs: 0,
    queries: 0,
    queryMs: 0,
    replays: 0,
    replayedStatements: 0,
  };
  const started = new WeakMap<object, number>();
  channel("http.client.request.start").subscribe((message) => {
    const { request } = message as { request: object };
    record.firstRequestMs ??= performance.now();
    record.requests++;
    started.set(request, performance.now());
  });
  channel("http.client.response.finish").subscribe((message) => {
    const { request } = message as { request: object };
    const start = started.get(request);
    if (start !== undefined) record.requestMs += performance.now() - start;
  });

  const replayed = new WeakSet<object>();
  const timed =
    (
      run: (...args: unknown[]) => unknown,
      add: (ms: number, args: unknown[]) => void,
    ) =>
    (...args: unknown[]) => {
      const start = performance.now();
      try {
        return run(...args);
      } finally {
        add(performance.now() - start, args);
      }
    };
  const dlopen = process.dlopen;
  process.dlopen = function (module: object, ...rest: unknown[]) {
    Reflect.apply(dlopen, process, [module, ...rest]);
    const addon = (module as { exports: Record<string, any> }).exports;
    if (typeof addon.CreateConnection !== "function") return;
    const query = (ms: number, [connection, sql]: unknown[]) => {
      record.queries++;
      record.queryMs += ms;
      if (!ddl.test(String(sql))) return;
      record.replayedStatements++;
      // A session that runs DDL replays a schema.
      if (!replayed.has(connection as object)) record.replays++;
      replayed.add(connection as object);
    };
    const wrapped = {
      CreateConnection: timed(addon.CreateConnection, (ms) => {
        record.sessions++;
        record.openMs += ms;
      }),
      CloseConnection: timed(addon.CloseConnection, (ms) => {
        record.closeMs += ms;
      }),
      QueryWithConnection: timed(addon.QueryWithConnection, query),
      QueryWithParamsConnection: timed(addon.QueryWithParamsConnection, query),
    };
    (module as { exports: object }).exports = { ...addon, ...wrapped };
  } as typeof process.dlopen;

  const write = () => {
    const usage = process.resourceUsage();
    record.wallMs = performance.now();
    record.cpuMs = (usage.userCPUTime + usage.systemCPUTime) / 1000;
    record.maxRssMiB = usage.maxRSS / 1024;
    writeFileSync(
      join(directory, process.pid + ".json"),
      JSON.stringify(record),
    );
  };
  process.on("exit", write);
  // Vitest stops its workers with a signal. Leave signals to the CLI itself.
  if (process.argv[1]?.includes("/vitest/dist/workers/"))
    process.once("SIGTERM", () => {
      write();
      process.kill(process.pid, "SIGTERM");
    });
}
