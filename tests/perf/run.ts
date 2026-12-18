import { baseline, stats, ms, exclusive } from "./metrics.ts";
import { workers } from "./workers.ts";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

type Entry = {
  name: string;
  pid: number;
  cat?: string;
  ts: number;
  dur: number;
  args: Record<string, string>;
};

const base = resolve(".profiles");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(join(base, "vitest-"));
const args = process.argv.slice(2);
const prior = baseline<{
  runMs: number;
  operations: { operation: string; totalMs: number }[];
}>(args);
const result = spawnSync(
  process.execPath,
  ["node_modules/vitest/vitest.mjs", "run", ...args],
  {
    stdio: "inherit",
    env: { ...process.env, CLICKBOX_TRACE_DIR: dir },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

// Merge the coordinator and fork exports after Vitest has flushed its SDKs.
const files = readdirSync(dir).filter((file) => /^\d+\.jsonl?$/.test(file));
const read = (file: string) => readFileSync(join(dir, file), "utf8");
const traceEvents: Entry[] = files
  .filter((f) => f.endsWith(".json"))
  .flatMap((f) => JSON.parse(read(f)));
if (!traceEvents.length) throw Error("Vitest exported no spans");
const cases = traceEvents.filter(
  (event) => event.name === "vitest.test.runner.run.test",
);
const mapper: Entry[] = [];
const counts = new Map<Entry, { sessions: number; replays: number }>();
for (const file of files.filter((f) => f.endsWith(".jsonl"))) {
  for (const line of read(file).trimEnd().split("\n")) {
    // Native spans end inside-out, so the last entry owns this request.
    // A shared language server can outlive a test. Leave ambiguous requests
    // and suite teardown unattached instead of guessing a parent.
    const request: Entry[] = JSON.parse(line);
    const root = request.at(-1)!;
    const matches = cases.filter(
      (t) =>
        String(t.pid) === root.args.worker &&
        t.ts <= root.ts &&
        root.ts < t.ts + t.dur,
    );
    if (matches.length === 1) {
      const owner = matches[0]!;
      root.args.parent = owner.args.span!;
      const count = counts.get(owner) ?? { sessions: 0, replays: 0 };
      for (const span of request) {
        span.args.test = owner.args["vitest.test.name"]!;
        if (span.name === "chDB.session") count.sessions++;
        if (span.name === "Migrator.applySteps") count.replays++;
      }
      counts.set(owner, count);
    }
    mapper.push(...request);
  }
}
traceEvents.push(...mapper);
const trace = join(dir, "trace.json");
writeFileSync(trace, JSON.stringify({ traceEvents }));
for (const file of files) unlinkSync(join(dir, file));

const tests = cases
  .sort((a, b) => b.dur - a.dur)
  .map((event) => ({
    test: event.args["vitest.test.name"],
    ms: event.dur / 1000,
    ...counts.get(event),
  }));
const children = Object.groupBy(mapper, (span) => span.args.parent ?? "");
const operations = Object.entries(Object.groupBy(mapper, (s) => s.name))
  .map(([operation, spans]) => {
    const ordered = spans!.toSorted((a, b) => a.ts - b.ts);
    const seen = new Set<number>();
    const first: number[] = [],
      repeat: number[] = [];
    let self = 0;
    for (const span of ordered) {
      (seen.has(span.pid) ? repeat : first).push(span.dur / 1000);
      seen.add(span.pid);
      self += exclusive(span, children[span.args.span!] ?? []);
    }
    const durations = [...first, ...repeat];
    const totalMs = ms(durations.reduce((a, b) => a + b, 0));
    const old = prior?.operations.find((row) => row.operation === operation);
    return {
      operation,
      calls: durations.length,
      totalMs,
      selfMs: ms(self / 1000),
      firstMs: stats(first).p50,
      repeatMs: repeat.length ? stats(repeat).p50 : null,
      ...stats(durations),
      maxMs: ms(Math.max(...durations)),
      ...(old ? { deltaMs: ms(totalMs - old.totalMs) } : {}),
    };
  })
  .sort((a, b) => b.selfMs - a.selfMs);
const testRun = traceEvents.find((event) => event.name === "vitest.test_run");
const summary = {
  recordedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  args,
  workers,
  exitCode: process.exitCode,
  runMs: testRun ? testRun.dur / 1000 : null,
  ...(prior && testRun
    ? { runDeltaMs: ms(testRun.dur / 1000 - prior.runMs) }
    : {}),
  tests,
  operations,
};
writeFileSync(
  join(dir, "summary.json"),
  JSON.stringify(summary, null, 2) + "\n",
);
console.table(tests.slice(0, 10));
if (operations.length) console.table(operations);
if (summary.runDeltaMs !== undefined)
  console.log("Run delta (ms)", summary.runDeltaMs);
console.log("Local profile:", dir);
