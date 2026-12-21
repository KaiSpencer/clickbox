import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// Preloaded into CLI processes by tests/perf/migrations.ts with --import.
// The chDB ESM entry re-exports its CommonJS module, so patching the shared
// Session prototype observes every embedded query without product hooks.
// A session that runs DDL is one replay of (part of) the migration history.
const out = process.env.CLICKBOX_BENCH_PROBE;
const { Session } = createRequire(
  join(import.meta.dirname, "../../packages/cli/package.json"),
)("chdb");
const ddl = /^\s*(CREATE|ALTER|RENAME|DROP)\b/i;
// Per session, the index of its replay in `replays`, once it runs DDL.
const sessions = new WeakMap<object, { replay?: number }>();
const replays: number[] = [];
let opened = 0;
let queries = 0;
for (const method of ["query", "queryBind"] as const) {
  const original = Session.prototype[method];
  Session.prototype[method] = function (
    this: object,
    sql: string,
    ...rest: unknown[]
  ) {
    queries++;
    let state = sessions.get(this);
    if (!state) {
      sessions.set(this, (state = {}));
      opened++;
    }
    if (ddl.test(sql)) {
      state.replay ??= replays.push(0) - 1;
      replays[state.replay]!++;
    }
    return original.call(this, sql, ...rest);
  };
}

function write() {
  if (!out) return;
  writeFileSync(
    out,
    JSON.stringify({
      sessions: opened,
      queries,
      replays: replays.length,
      replayedStatements: replays,
      maxRssMiB: process.resourceUsage().maxRSS / 1024,
    }),
  );
}
process.on("exit", write);
process.on("SIGTERM", () => {
  write();
  process.exit(143);
});
