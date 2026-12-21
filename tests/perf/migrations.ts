import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { cpus, totalmem, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseline, ms, stats } from "./metrics.ts";
import { generate, shapes, tiers, type Shape } from "./schema-gen.ts";

// Measures the migration CLI on generated projects. Each command runs in a
// fresh process with tests/perf/chdb-probe.ts preloaded, which counts chDB
// sessions and history replays and records peak RSS. Live commands go
// through a counting HTTP proxy in this process. No timing gates.
const usage =
  "Usage: nub run bench:migrations <" +
  [...Object.keys(tiers), ...shapes].join("|") +
  "> [--offline] [--samples N] [--limit-minutes N] [--only 'command,...'] [--baseline .profiles/migrations-EXAMPLE/benchmark.json]";
const args = process.argv.slice(2);
type Row = {
  command: string;
  phase: "offline" | "live";
  samples: number;
  ms: number;
  p95Ms: number;
  maxRssMiB: number;
  sessions: number;
  replays: number;
  replayedStatements: number[];
  requests?: number;
  maxRequestLineBytes?: number;
  ok: boolean;
  error?: string;
  deltaMs?: number;
};
const prior = baseline<{ rows: Row[] }>(args);
const { values, positionals } = parseArgs({
  args,
  allowPositionals: true,
  options: {
    offline: { type: "boolean" },
    samples: { type: "string" },
    "limit-minutes": { type: "string", default: "20" },
    only: { type: "string" },
  },
});
// --only "migrate check,plan (applied target)" measures a subset. Live
// commands still run the empty-target plan and apply they depend on.
const only = values.only?.split(",").map((name) => name.trim());
const wanted = (command: string) => !only || only.includes(command);
const shape = positionals[0] as Shape;
if (!(shape in tiers) && !shapes.includes(shape as never)) throw Error(usage);
const samples = Number(values.samples ?? (shape === "large" ? 1 : 3));
const limit = Number(values["limit-minutes"]) * 60_000;

const repo = resolve(import.meta.dirname, "../..");
const cli = join(repo, "packages/cli/dist/index.js");
const probe = join(import.meta.dirname, "chdb-probe.ts");
const work = mkdtempSync(join(tmpdir(), "clickbox-bench-"));
const project = generate(join(work, "project"), shape);
const probeFile = join(work, "probe.json");
const port = process.env.CLICKBOX_E2E_PORT || "18123";
const upstream = new URL(
  process.env.CLICKBOX_E2E_URL ?? `http://default:clickbox@127.0.0.1:${port}`,
);

// A pass-through proxy that counts requests and the longest request line.
const traffic = { requests: 0, maxLine: 0 };
const proxy = createServer({ maxHeaderSize: 64 << 20 }, (req, res) => {
  traffic.requests++;
  traffic.maxLine = Math.max(
    traffic.maxLine,
    Buffer.byteLength(`${req.method} ${req.url} HTTP/${req.httpVersion}`),
  );
  const forward = request(
    {
      host: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers: req.headers,
    },
    (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    },
  );
  forward.on("error", (error) => res.destroy(error));
  req.pipe(forward);
});

// Measure the CLI under plain Node, as tests/perf/memory.ts does.
const env: NodeJS.ProcessEnv = { ...process.env, CLICKBOX_URL: "" };
delete env.NODE_OPTIONS;
delete env.NODE_COMPILE_CACHE;

type Result = {
  ms: number;
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  probe: {
    sessions: number;
    replays: number;
    replayedStatements: number[];
    maxRssMiB: number;
  };
  requests: number;
  maxRequestLineBytes: number;
};
function cliRun(argv: string[], url = "", cwd = project.root) {
  rmSync(probeFile, { force: true });
  traffic.requests = 0;
  traffic.maxLine = 0;
  const start = performance.now();
  const child = spawn(
    process.execPath,
    ["--import", probe, cli, ...argv, "--json"],
    {
      cwd,
      env: { ...env, CLICKBOX_URL: url, CLICKBOX_BENCH_PROBE: probeFile },
    },
  );
  let stdout = "",
    stderr = "",
    timedOut = false;
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, limit);
  return new Promise<Result>((done) =>
    child.on("close", (status) => {
      clearTimeout(timer);
      const elapsed = performance.now() - start;
      let data: Result["probe"] = {
        sessions: 0,
        replays: 0,
        replayedStatements: [],
        maxRssMiB: 0,
      };
      try {
        data = JSON.parse(readFileSync(probeFile, "utf8"));
      } catch {}
      done({
        ms: elapsed,
        status,
        stdout,
        stderr,
        timedOut,
        probe: data,
        requests: traffic.requests,
        maxRequestLineBytes: traffic.maxLine,
      });
    }),
  );
}

const rows: Row[] = [];
const failed = new Set<string>();
// Run one command `count` times and check its JSON output after each run.
async function measure(
  command: string,
  argv: string[],
  check: (output: any) => void,
  options: {
    url?: string;
    cwd?: string;
    count?: number;
    before?: () => void;
    exit?: number;
    required?: boolean;
  } = {},
) {
  if (!wanted(command) && !options.required) return;
  const phase = options.url ? "live" : "offline";
  const results: Result[] = [];
  let error: string | undefined;
  for (let i = 0; i < (options.count ?? samples); i++) {
    options.before?.();
    const result = await cliRun(argv, options.url, options.cwd);
    results.push(result);
    try {
      if (result.timedOut)
        throw Error(`Stopped after ${values["limit-minutes"]} minutes`);
      assert.equal(result.status, options.exit ?? 0, result.stdout);
      check(JSON.parse(result.stdout));
    } catch (cause) {
      error = (cause instanceof Error ? cause.message : String(cause)).slice(
        0,
        500,
      );
      break;
    }
  }
  const last = results.at(-1)!;
  const time = stats(results.map((r) => r.ms));
  const old = prior?.rows.find((r) => r.command === command);
  const row: Row = {
    command,
    phase,
    samples: results.length,
    ms: time.p50,
    p95Ms: time.p95,
    maxRssMiB: ms(Math.max(...results.map((r) => r.probe.maxRssMiB))),
    sessions: last.probe.sessions,
    replays: last.probe.replays,
    replayedStatements: last.probe.replayedStatements,
    ...(phase === "live"
      ? {
          requests: last.requests,
          maxRequestLineBytes: last.maxRequestLineBytes,
        }
      : {}),
    ok: !error,
    ...(error ? { error } : {}),
    ...(old ? { deltaMs: ms(time.p50 - old.ms) } : {}),
  };
  rows.push(row);
  if (error) failed.add(command);
  console.log(
    `${command}: ${row.ms} ms, ${row.maxRssMiB} MiB, ${row.replays} replays` +
      (row.requests === undefined
        ? ""
        : `, ${row.requests} requests, ${row.maxRequestLineBytes} B line`) +
      (error ? " FAILED " + error : ""),
  );
  return JSON.parse(last.stdout || "null");
}

const migrations = ["migrations"];
const cache = join(project.root, ".clickbox");
const original = readFileSync(project.change.file, "utf8");
let edits = 0;

// Offline: chDB only, CLICKBOX_URL empty.
await measure("migrate check", ["migrate", "check", ...migrations], (o) =>
  assert.equal(o.replayed, project.statements),
);
await measure(
  "generate --preview (cold cache)",
  ["migrate", "generate", "bench", ...migrations, "--preview"],
  (o) => assert.deepEqual(o.sql, []),
  { before: () => rmSync(cache, { recursive: true, force: true }) },
);
await measure(
  "generate --preview (warm cache)",
  ["migrate", "generate", "bench", ...migrations, "--preview"],
  (o) => assert.deepEqual(o.sql, []),
);
await measure(
  "generate --preview (one change)",
  ["migrate", "generate", "bench", ...migrations, "--preview"],
  (o) => assert.equal(o.sql.length, 1),
  {
    // A new column name per sample: history stays cached, the edit is new.
    before: () =>
      writeFileSync(
        project.change.file,
        project.change.sql.replace("bench_change", "bench_change_" + edits++),
      ),
  },
);
writeFileSync(project.change.file, original);
await measure("check --offline", ["check", "--offline"], (o) => {
  assert.equal(o.errors, 0);
  assert.equal(o.checked, Math.min(20, project.tables.length));
});
const job = project.backfill;
if (job)
  await measure(
    "backfill create",
    [
      "backfill",
      "create",
      "bench",
      ...migrations,
      "--view",
      job.view,
      "--from",
      "0",
      "--to",
      String(project.batches),
      "--batch-size",
      "1",
    ],
    (o) => assert.equal(o.spec.destination, job.destination),
    { count: 1 },
  );

// Live: one server, two disposable databases.
async function admin(query: string, database?: string) {
  const url = new URL(upstream);
  url.username = url.password = "";
  if (database) url.searchParams.set("database", database);
  const response = await fetch(url, {
    method: "POST",
    body: query,
    headers: {
      authorization:
        "Basic " +
        Buffer.from(
          decodeURIComponent(upstream.username) +
            ":" +
            decodeURIComponent(upstream.password),
        ).toString("base64"),
    },
  });
  const text = await response.text();
  if (!response.ok) throw Error(text.slice(0, 500));
  return text.trim();
}
// Stamped like e2e/setup.ts, so its sweep removes leftovers after a day.
const databaseName = () =>
  "cb_" +
  new Date().toISOString().replace(/\D/g, "").slice(0, 14) +
  "_" +
  crypto.randomUUID().replaceAll("-", "").slice(0, 20);
let server: string | undefined;
const databases: string[] = [];
const offline = [
  "migrate check",
  "generate --preview (cold cache)",
  "generate --preview (warm cache)",
  "generate --preview (one change)",
  "check --offline",
  "backfill create",
];
if (!values.offline && (!only || only.some((c) => !offline.includes(c)))) {
  if (!process.env.CLICKBOX_E2E_URL)
    execFileSync(
      "docker",
      ["compose", "-f", "compose.yaml", "up", "-d", "--wait", "clickhouse"],
      { cwd: join(repo, "e2e"), stdio: "inherit" },
    );
  // The image's entrypoint can restart the server just after it is healthy.
  for (let attempt = 1; !server; attempt++)
    server = await admin("SELECT version()").catch((error) => {
      if (attempt === 30) throw error;
      return new Promise<undefined>((done) => setTimeout(done, 1000));
    });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const address = proxy.address();
  assert(address && typeof address === "object");
  const target = (db: string) => {
    const url = new URL(upstream);
    url.host = "127.0.0.1:" + address.port;
    url.pathname = "/" + db;
    return url.href;
  };
  const [main, adopted] = [databaseName(), databaseName()];
  for (const db of [main, adopted]) {
    await admin("CREATE DATABASE " + db);
    databases.push(db);
  }
  try {
    const url = target(main);
    const live = (
      command: string,
      argv: string[],
      check: (output: any) => void,
      count?: number,
      required?: boolean,
    ) => measure(command, argv, check, { url, count, required });
    const empty = await live(
      "plan (empty target)",
      ["migrate", "plan", ...migrations],
      (o) => assert.equal(o.pending, project.statements),
      1,
      true,
    );
    await live(
      "apply (empty target)",
      [
        "migrate",
        "apply",
        ...migrations,
        ...(empty?.confirmation ? ["--confirm", empty.confirmation] : []),
      ],
      (o) => assert.equal(o.applied.length, project.statements),
      1,
      true,
    );
    if (!failed.has("apply (empty target)")) {
      await live(
        "plan (applied target)",
        ["migrate", "plan", ...migrations],
        (o) => assert.equal(o.pending, 0),
      );
      await live("status", ["migrate", "status", ...migrations], (o) =>
        assert.equal(o.applied, project.statements),
      );
      await live("schema diff", ["schema", "diff", ...migrations], (o) =>
        assert.deepEqual(o.changes, []),
      );
      if (job && !failed.has("backfill create"))
        await live(
          `backfill run (${project.batches} batches)`,
          ["backfill", "run", "bench", ...migrations, "--ingestion-paused"],
          (o) => {
            assert.equal(o.state, "verified");
            assert.equal(o.completed, project.batches);
          },
          1,
        );
      // One destructive change on the applied target binds every managed
      // name in deploymentIdentity. Track the request line as the schema grows.
      const risky = join(project.migrations, "29991231000000_bench_drop");
      mkdirSync(risky);
      writeFileSync(join(risky, "migration.sql"), project.risky + ";\n");
      const pending = await live(
        "plan (one risky change)",
        ["migrate", "plan", ...migrations],
        (o) => {
          assert.equal(o.pending, 1);
          assert(o.confirmation);
        },
      );
      if (pending?.confirmation)
        await live(
          "apply (one risky change)",
          [
            "migrate",
            "apply",
            ...migrations,
            "--confirm",
            pending.confirmation,
          ],
          (o) => assert.equal(o.applied.length, 1),
          1,
        );
    }
    // Adopt the same schema from a second database into a fresh project.
    if (wanted("adopt") || wanted("adopt --apply")) {
      const fresh = join(work, "adopt");
      mkdirSync(fresh);
      const ordered = Object.entries(project.schema).sort(
        ([a], [b]) => Number(a.startsWith("mv_")) - Number(b.startsWith("mv_")),
      );
      for (const [, sql] of ordered) await admin(sql, adopted);
      const adoptUrl = target(adopted);
      await measure(
        "adopt",
        ["migrate", "adopt", "migrations"],
        (o) => assert.equal(o.objects.length, ordered.length),
        { url: adoptUrl, cwd: fresh, count: 1 },
      );
      if (!failed.has("adopt"))
        await measure(
          "adopt --apply",
          ["migrate", "adopt", "--apply", "migrations"],
          (o) => assert.equal(o.recorded, true),
          { url: adoptUrl, cwd: fresh, count: 1 },
        );
    }
  } finally {
    for (const db of databases) await admin("DROP DATABASE " + db + " SYNC");
    proxy.close();
  }
}
rmSync(work, { recursive: true, force: true });

mkdirSync(join(repo, ".profiles"), { recursive: true });
const file = join(
  mkdtempSync(join(repo, ".profiles", "migrations-" + shape + "-")),
  "benchmark.json",
);
const summary = {
  recordedAt: new Date().toISOString(),
  shape,
  project: {
    tables: project.tables.length,
    views: project.views.length,
    columns: project.columns,
    statements: project.statements,
    batches: project.batches,
  },
  samples,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpu: cpus()[0]?.model,
  cpus: cpus().length,
  memoryGiB: Math.round(totalmem() / 2 ** 30),
  // The embedded engine version as chDB reports it.
  chdb: execFileSync(
    process.execPath,
    [
      "-e",
      'console.log(require("chdb").query("SELECT version()", "TSV").trim())',
    ],
    { cwd: join(repo, "packages/cli"), encoding: "utf8", env },
  ).trim(),
  server,
  rows,
};
writeFileSync(file, JSON.stringify(summary, null, 2) + "\n");
console.table(
  rows.map((r) => ({
    command: r.command,
    ms: r.ms,
    maxRssMiB: r.maxRssMiB,
    replays: r.replays,
    requests: r.requests,
    maxRequestLineBytes: r.maxRequestLineBytes,
    ok: r.ok,
    ...(r.deltaMs === undefined ? {} : { deltaMs: r.deltaMs }),
  })),
);
console.log(file);
if (failed.size) process.exitCode = 1;
