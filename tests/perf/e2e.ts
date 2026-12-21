import { baseline, ms, stats } from "./metrics.ts";
import type { ProcessRecord } from "./process-probe.ts";
import { workers } from "./workers.ts";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Suite times include fixtures, which run inside each test.
// Profiles an E2E run: wall clock, suites, tests, CLI processes, requests and
// embedded sessions. Pass Vitest arguments through, for example a test file.
type Assertion = {
  fullName: string;
  status: string;
  duration?: number | null;
};
type Results = {
  testResults: {
    name: string;
    startTime: number;
    endTime: number;
    assertionResults: Assertion[];
  }[];
};
type Summary = { wallMs: number; totals: Record<string, number> };

const args = process.argv.slice(2);
const prior = baseline<Summary>(args);
const base = resolve(".profiles");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(join(base, "e2e-"));
const processes = join(dir, "processes");
mkdirSync(processes);
const probe = pathToFileURL(join(import.meta.dirname, "process-probe.ts")).href;
const output = join(dir, "vitest.json");
const start = performance.now();
const run = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--project",
    "e2e",
    "--exclude",
    "e2e/packaging.e2e.test.ts",
    "--reporter=default",
    "--reporter=json",
    "--outputFile.json=" + output,
    ...args,
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      CLICKBOX_PROCESS_DIR: processes,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${probe}`,
    },
  },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
const wallMs = performance.now() - start;

const results: Results = JSON.parse(readFileSync(output, "utf8"));
const suites = results.testResults
  .map((suite) => ({
    suite: basename(suite.name),
    ms: ms(suite.endTime - suite.startTime),
    tests: suite.assertionResults.length,
  }))
  .sort((a, b) => b.ms - a.ms);
const tests = results.testResults
  .flatMap((suite) =>
    suite.assertionResults.map((test) => ({
      id: basename(suite.name) + " > " + test.fullName,
      status: test.status,
      ms: ms(test.duration ?? 0),
    })),
  )
  .sort((a, b) => a.id.localeCompare(b.id));
const records = readdirSync(processes).map((file): ProcessRecord =>
  JSON.parse(readFileSync(join(processes, file), "utf8")),
);
rmSync(processes, { recursive: true });
const sum = (rows: ProcessRecord[], key: keyof ProcessRecord) =>
  ms(rows.reduce((n, row) => n + Number(row[key] ?? 0), 0));
const describe = (rows: ProcessRecord[]) => ({
  processes: rows.length,
  wallMs: sum(rows, "wallMs"),
  cpuMs: sum(rows, "cpuMs"),
  beforeFirstRequestMs: sum(rows, "firstRequestMs"),
  requests: sum(rows, "requests"),
  requestMs: sum(rows, "requestMs"),
  sessions: sum(rows, "sessions"),
  openMs: sum(rows, "openMs"),
  closeMs: sum(rows, "closeMs"),
  replays: sum(rows, "replays"),
  replayedStatements: sum(rows, "replayedStatements"),
  queryMs: sum(rows, "queryMs"),
  maxRssMiB: ms(Math.max(0, ...rows.map((row) => row.maxRssMiB))),
});
const commands = Object.entries(Object.groupBy(records, (r) => r.command))
  .map(([command, rows]) => ({
    command,
    ...describe(rows!),
    p50Ms: stats(rows!.map((row) => row.wallMs)).p50,
  }))
  .sort((a, b) => b.wallMs - a.wallMs);
const cli = records.filter((r) => r.command.startsWith("clickbox "));
const suiteMs = suites.reduce((n, suite) => n + suite.ms, 0);
const totals = {
  tests: tests.length,
  // Cumulative across parallel workers. Do not add these to the wall clock.
  suiteMs: ms(suiteMs),
  workerUtilisation: ms(suiteMs / (wallMs * workers)),
  cliProcesses: cli.length,
  cliMs: sum(cli, "wallMs"),
  requests: sum(records, "requests"),
  sessions: sum(records, "sessions"),
  replays: sum(records, "replays"),
  replayedStatements: sum(records, "replayedStatements"),
};
writeFileSync(
  join(dir, "summary.json"),
  JSON.stringify(
    {
      recordedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform + "/" + process.arch,
      args,
      workers,
      exitCode: process.exitCode,
      wallMs: ms(wallMs),
      totals,
      suites,
      commands,
      tests,
    },
    null,
    2,
  ) + "\n",
);
console.table(suites.slice(0, 12));
console.table(commands.slice(0, 16));
console.table(
  Object.entries({ wallMs: ms(wallMs), ...totals }).map(([metric, value]) => {
    const old =
      metric === "wallMs" ? prior?.wallMs : prior?.totals[metric as string];
    return {
      metric,
      value,
      ...(old === undefined ? {} : { baseline: old, delta: ms(value - old) }),
    };
  }),
);
console.log("Local profile:", dir);
