import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { cli, clickbox as inWorker } from "./fixtures.ts";
import type { ProxyRequest } from "./proxy.ts";
import { fixture } from "./server.ts";

export type Outcome = { readonly code: number; readonly json: any };
export type Spec = {
  source: string;
  destination: string;
  from: number;
  to: number;
  batchSize: number;
  requires?: string;
};

// Loads a table again in a session with this time zone, which its DateTime
// columns without one then use. A restarted server does the same with its own.
export const reload = Effect.fn(function* (
  url: string,
  table: string,
  zone: string,
) {
  const client = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createClient({ url, clickhouse_settings: { session_timezone: zone } }),
    ),
    (c) => Effect.promise(() => c.close()),
  );
  for (const query of [`DETACH TABLE ${table} SYNC`, `ATTACH TABLE ${table}`])
    yield* Effect.tryPromise(() => client.command({ query }));
});
// The comparison with a read of the whole table.
export const comparing = /^SELECT \(SELECT countIf/;

export const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);
export const never = () => new Promise<never>(() => {});
export const uncertain =
  "Uncertain batch or inconsistent journal. Inspect the destination and batch attempts before retrying.";

// The batch statement sends its SQL in the body and its bounds as parameters.
export const batch = (from: number) => (request: ProxyRequest) =>
  request.sql.startsWith("INSERT INTO copies SELECT") &&
  request.params.get("param_from") === String(from);
// A journal append sends one JSON row in the body.
export const append = (path: string, phase: string) =>
  new RegExp(`FORMAT JSONEachRow[^]*"path":"${path}"[^]*"phase":"${phase}"`);

export const copySql = (source: string, destination: string) =>
  `INSERT INTO ${destination} SELECT id FROM ${source} WHERE id >= {from:UInt64} AND id < {to:UInt64}`;
// Exact: every source row in the range once, nothing else.
export const exactCopy = (source: string, destination: string) =>
  `SELECT (SELECT arraySort(groupArray(id)) FROM ${destination} WHERE id >= {from:UInt64} AND id < {to:UInt64}) = ` +
  `(SELECT arraySort(groupArray(id)) FROM ${source} WHERE id >= {from:UInt64} AND id < {to:UInt64}) AS ok`;

export const project = Effect.fn("Backfill.project")(function* (
  options: {
    apply?: boolean;
    // Run commands in this worker. Only for tests about what a job decides,
    // never about how a process dies, resumes or races another.
    shared?: boolean;
  } = {},
) {
  const f = yield* fixture;
  const copies = "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id";
  yield* f.file("schema/copies.sql", copies);
  const migration = yield* f.addMigration("copies", copies);
  yield* f.command("INSERT INTO events SELECT number + 1 FROM numbers(10)");
  const writeJob = (
    name: string,
    spec: Spec,
    sql = copySql(spec.source, spec.destination),
    verify = exactCopy(spec.source, spec.destination),
  ) =>
    Effect.gen(function* () {
      yield* f.fs.makeDirectory(join(f.dir, "backfills", name), {
        recursive: true,
      });
      yield* f.file(`backfills/${name}/backfill.json`, JSON.stringify(spec));
      yield* f.file(`backfills/${name}/backfill.sql`, sql);
      yield* f.file(`backfills/${name}/verify.sql`, verify);
    });
  // Four batches: [1,4) [4,7) [7,10) and the partial [10,11).
  const spec: Spec = {
    source: "events",
    destination: "copies",
    from: 1,
    to: 11,
    batchSize: 3,
  };
  yield* writeJob("copy", spec);
  const argv = (args: ReadonlyArray<string>) => [
    cli,
    ...args,
    f.migrations,
    "--json",
  ];
  const env = (url: string) => ({ ...process.env, CLICKBOX_URL: url });
  // Runs the CLI as an operator would, from the project directory.
  const start = (args: ReadonlyArray<string>, url = f.url) =>
    new Promise<Outcome>((resolve) =>
      execFile(
        process.execPath,
        argv(args),
        { cwd: f.dir, env: env(url) },
        (error, stdout) =>
          resolve({
            code: error ? Number(error.code) : 0,
            json: stdout ? JSON.parse(stdout) : undefined,
          }),
      ),
    );
  const clickbox = (args: ReadonlyArray<string>, url = f.url) =>
    options.shared
      ? inWorker([...args, f.migrations, "--json"], url, f.dir).pipe(
          Effect.map(({ exitCode, stdout }): Outcome => ({
            code: exitCode,
            json: JSON.parse(stdout),
          })),
        )
      : Effect.promise(() => start(args, url));
  // A CLI process the test can kill.
  const spawned = (args: ReadonlyArray<string>, url: string) => {
    const child = spawn(process.execPath, argv(args), {
      cwd: f.dir,
      env: env(url),
      stdio: "ignore",
    });
    return { child, exited: once(child, "exit") };
  };
  const run = (job = "copy", url?: string, ...flags: string[]) =>
    clickbox(["backfill", "run", job, "--ingestion-paused", ...flags], url);
  const resume = (job = "copy", url?: string) =>
    clickbox(["backfill", "resume", job, "--ingestion-paused"], url);
  const status = (job = "copy", url?: string) =>
    clickbox(["backfill", "status", job], url);
  const ids = (table = "copies") =>
    f
      .rows(`SELECT toString(id) AS n FROM ${table} ORDER BY id`)
      .pipe(Effect.map((rows) => rows.map((row: any) => Number(row.n))));
  // UInt64 ids beyond what a JavaScript number holds, as decimal strings.
  const bigIds = (table: string) =>
    f
      .rows(`SELECT toString(id) AS n FROM ${table} ORDER BY id`)
      .pipe(Effect.map((rows) => rows.map((row: any) => row.n as string)));
  // Journal rows of this database as "path phase", plus the attempt of each.
  // The CLI creates the backfill journal on its first write.
  const entries = Effect.gen(function* () {
    const [exists] = yield* f.rows("EXISTS TABLE " + f.backfills);
    if (!(exists as { result: number }).result) return [];
    const rows = yield* f.rows(
      `SELECT path, phase FROM ${f.backfills} WHERE database_name=currentDatabase() ORDER BY path, phase`,
    );
    return rows.map((row: any) => row.path + " " + row.phase);
  });
  if (options.apply ?? true) yield* f.exec(["migrate", "apply"]);
  return {
    ...f,
    migration,
    spec,
    writeJob,
    start,
    clickbox,
    spawned,
    run,
    resume,
    status,
    ids,
    bigIds,
    entries,
  };
});
export const done = (...batches: number[]) =>
  batches.flatMap((i) => [`copy/${i} started`, `copy/${i} succeeded`]);
export const verified = (completed: number, name = "copy") => ({
  code: 0,
  json: { name, total: 4, completed, state: "verified" },
});

export const parallelProject = Effect.gen(function* () {
  const p = yield* project();
  yield* p.file(
    "backfills/copy/backfill.json",
    JSON.stringify({
      version: 2,
      source: "events",
      destination: "copies",
      strategy: "range",
      range: { type: "UInt64", column: "id", from: 1, to: 11 },
      batchSize: 3,
      concurrency: 2,
    }),
  );
  return p;
});
