import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { cli } from "./fixtures.ts";
import { proxy, until, type ProxyRequest } from "./proxy.ts";
import {
  connect,
  createUsers,
  database,
  fixtureWith,
  missingInsert,
  role,
  serverTests,
} from "./server.ts";

// Faults are caused between the CLI and a real server, never by editing the
// journal. Each case checks what the operator is told, what the backfill
// journal holds and the exact destination rows.

type Outcome = { readonly code: number; readonly json: any };
type Spec = {
  source: string;
  destination: string;
  from: number;
  to: number;
  batchSize: number;
  requires?: string;
};

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);
const never = () => new Promise<never>(() => {});
const uncertain =
  "Uncertain batch or inconsistent journal. Inspect the destination and batch attempts before retrying.";

// The batch statement sends its SQL in the body and its bounds as parameters.
const batch = (from: number) => (request: ProxyRequest) =>
  request.sql.startsWith("INSERT INTO copies SELECT") &&
  request.params.get("param_from") === String(from);
// A journal append sends one JSON row in the body.
const append = (path: string, phase: string) =>
  new RegExp(`FORMAT JSONEachRow[^]*"path":"${path}"[^]*"phase":"${phase}"`);

const copySql = (source: string, destination: string) =>
  `INSERT INTO ${destination} SELECT id FROM ${source} WHERE id >= {from:UInt64} AND id < {to:UInt64}`;
// Exact: every source row in the range once, nothing else.
const exactCopy = (source: string, destination: string) =>
  `SELECT (SELECT arraySort(groupArray(id)) FROM ${destination} WHERE id >= {from:UInt64} AND id < {to:UInt64}) = ` +
  `(SELECT arraySort(groupArray(id)) FROM ${source} WHERE id >= {from:UInt64} AND id < {to:UInt64}) AS ok`;

const project = Effect.fn("Backfill.project")(function* (
  options: { apply?: boolean } = {},
) {
  const f = yield* fixtureWith({ privateJournal: true });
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
  const clickbox = (args: ReadonlyArray<string>, url?: string) =>
    Effect.promise(() => start(args, url));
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
const done = (...batches: number[]) =>
  batches.flatMap((i) => [`copy/${i} started`, `copy/${i} succeeded`]);
const verified = (completed: number, name = "copy") => ({
  code: 0,
  json: { name, total: 4, completed, state: "verified" },
});

const parallelProject = Effect.gen(function* () {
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
serverTests("Backfill faults", (it) => {
  it.effect(
    "requires both per-batch checks and a final check without repeating any inserts",
    () =>
      Effect.gen(function* () {
        const p = yield* parallelProject;
        const finish = yield* p.addMigration(
          "finish",
          "CREATE TABLE finished (id UInt32) ENGINE=Memory",
        );
        yield* p.file(
          "migrations/" + finish + "/requires.json",
          JSON.stringify({ backfill: "copy" }),
        );
        // Introduce an independently controlled check failure, leaving job SQL unchanged.
        yield* p.command(
          "CREATE TABLE checks (lower UInt64, upper UInt64) ENGINE=Memory",
        );
        yield* p.command("INSERT INTO checks VALUES (1,4),(1,11)");
        yield* p.file(
          "backfills/copy/verify.sql",
          exactCopy("events", "copies").replace(
            " AS ok",
            " AND NOT EXISTS (SELECT 1 FROM checks WHERE lower={from:UInt64} AND upper={to:UInt64}) AS ok",
          ),
        );
        const network = yield* proxy(p.url, {});
        const first = yield* p.run("copy", network.url, "--concurrency", "1");
        expect(first.json.error).toContain("Verification failed for batch 0");
        expect((yield* p.status()).json.batches[0].phase).toBe(
          "verification failed",
        );
        yield* p.command("TRUNCATE TABLE checks");
        yield* p.command("INSERT INTO checks VALUES (1,11)");
        expect((yield* p.resume("copy", network.url)).json.error).toContain(
          "Full-range verification failed",
        );
        expect((yield* p.status()).json).toMatchObject({
          state: "paused",
          completed: 4,
        });
        expect((yield* p.exec(["migrate", "plan"])).blocker.job).toBe("copy");
        yield* p.command("TRUNCATE TABLE checks");
        expect((yield* p.resume("copy", network.url)).json.state).toBe(
          "verified",
        );
        for (const n of [1, 4, 7, 10])
          expect(network.sent(batch(n))).toHaveLength(1);
        yield* p.exec(["migrate", "apply"]);
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );
  it.effect("drains both reserved writes on SIGINT before a safe resume", () =>
    Effect.gen(function* () {
      const p = yield* parallelProject;
      const release = Promise.withResolvers<void>();
      const network = yield* proxy(p.url, {
        rules: [
          {
            match: /^INSERT INTO copies SELECT/,
            fault: { holdRequest: () => release.promise },
          },
        ],
      });
      const run = p.spawned(
        ["backfill", "run", "copy", "--ingestion-paused"],
        network.url,
      );
      yield* until(
        () =>
          network.requests.some(batch(1)) && network.requests.some(batch(4)),
      );
      run.child.kill("SIGINT");
      release.resolve();
      yield* Effect.promise(() => run.exited);
      expect((yield* p.status()).json).toMatchObject({
        state: "paused",
        completed: 2,
      });
      expect(network.sent(batch(7))).toHaveLength(0);
      expect((yield* p.resume()).json.state).toBe("verified");
      expect(yield* p.ids()).toEqual(range(1, 11));
    }),
  );
  it.effect(
    "drains two workers on pause and remembers out-of-order verification",
    () =>
      Effect.gen(function* () {
        const p = yield* parallelProject;
        const hold = Promise.withResolvers<void>();
        const other = Promise.withResolvers<void>();
        const proxyServer = yield* proxy(p.url, {
          rules: [
            { match: batch(1), fault: { holdRequest: () => hold.promise } },
            { match: batch(7), fault: { holdRequest: () => other.promise } },
          ],
        });
        const running = p.start(
          ["backfill", "run", "copy", "--ingestion-paused"],
          proxyServer.url,
        );
        yield* until(() => proxyServer.requests.some(batch(7)));
        expect(proxyServer.sent(batch(10))).toHaveLength(0);
        expect((yield* p.status()).json.batches[1].phase).toBe("verified");
        yield* p.clickbox(["backfill", "pause", "copy"]);
        hold.resolve();
        other.resolve();
        expect((yield* Effect.promise(() => running)).json).toMatchObject({
          state: "paused",
          completed: 3,
        });
        expect(proxyServer.sent(batch(10))).toHaveLength(0);
        expect((yield* p.resume()).json.state).toBe("verified");
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );
  it.effect(
    "resolves multiple ambiguous writes separately and verifies without replay",
    () =>
      Effect.gen(function* () {
        const p = yield* parallelProject;
        const faulty = yield* proxy(p.url, {
          rules: [
            { match: batch(1), fault: "loseResponse" },
            { match: batch(4), fault: "loseResponse" },
          ],
        });
        expect((yield* p.run("copy", faulty.url)).code).toBe(1);
        const status = yield* p.status();
        expect(
          status.json.batches
            .slice(0, 2)
            .map((b: { phase: string }) => b.phase),
        ).toEqual(["uncertain", "uncertain"]);
        expect((yield* p.resume()).code).toBe(1);
        expect((yield* p.clickbox(["backfill", "resolve", "copy"])).code).toBe(
          1,
        );
        yield* p.command("SYSTEM FLUSH LOGS");
        for (const index of ["1", "0"])
          expect(
            (yield* p.clickbox([
              "backfill",
              "resolve",
              "copy",
              "--batch",
              index,
            ])).code,
          ).toBe(0);
        expect((yield* p.resume()).json.state).toBe("verified");
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );
  it.effect(
    "retries an interrupted check and rejects parallel custom transformations",
    () =>
      Effect.gen(function* () {
        const p = yield* parallelProject;
        const check = yield* proxy(p.url, {
          rules: [
            {
              match: /^SELECT \(SELECT arraySort/,
              fault: "loseResponse",
              once: true,
            },
          ],
        });
        expect((yield* p.run("copy", check.url, "--batches", "1")).code).toBe(
          1,
        );
        expect((yield* p.status()).json.batches[0].phase).toBe("acknowledged");
        expect((yield* p.resume("copy", check.url)).json.state).toBe(
          "verified",
        );
        expect(check.sent(batch(1))).toHaveLength(1);
        expect(yield* p.ids()).toEqual(range(1, 11));
        yield* p.file(
          "backfills/copy/backfill.sql",
          copySql("events", "copies").replace("SELECT id", "SELECT id+1"),
        );
        expect((yield* p.status()).json.error).toContain(
          "Parallel execution requires",
        );
      }),
  );

  it.effect(
    "keeps one copy of a batch whose acknowledgement is lost and resolves it before resuming",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        const faulty = yield* proxy(p.url, {
          rules: [{ match: batch(4), fault: "loseResponse" }],
        });
        const failed = yield* p.run("copy", faulty.url);
        const [lost] = faulty.sent(batch(4));
        expect(lost!.outcome).toBe("lost");
        expect(failed).toEqual({
          code: 1,
          json: {
            error: `copy: Unknown outcome for batch 1 (${lost!.queryId}). Automatic retry blocked.`,
          },
        });
        const blocked = [...done(0), "copy/1 started"];
        expect(yield* p.entries).toEqual(blocked);
        expect(yield* p.ids()).toEqual(range(1, 7));
        expect(yield* p.status()).toEqual({
          code: 0,
          json: {
            name: "copy",
            total: 4,
            completed: 1,
            state: "blocked",
            reason: uncertain,
          },
        });
        // A plain rerun, through the same faulty network or not, never repeats it.
        for (const retry of [p.run("copy", faulty.url), p.run(), p.resume()])
          expect(yield* retry).toEqual({
            code: 1,
            json: { error: "copy: " + uncertain },
          });
        expect(faulty.sent(batch(4))).toHaveLength(1);
        expect(yield* p.entries).toEqual(blocked);
        expect(yield* p.ids()).toEqual(range(1, 7));
        yield* p.writeJob("copy", { ...p.spec, to: 12 });
        expect((yield* p.clickbox(["backfill", "resolve", "copy"])).code).toBe(
          1,
        );
        expect(yield* p.entries).toEqual(blocked);
        yield* p.writeJob("copy", p.spec);
        yield* p.command("SYSTEM FLUSH LOGS");
        expect(
          (yield* p.clickbox(["backfill", "resolve", "copy"])).json,
        ).toMatchObject({
          state: "paused",
          completed: 2,
          attempt: lost!.queryId,
        });
        expect((yield* p.clickbox(["backfill", "resolve", "copy"])).code).toBe(
          1,
        );
        expect(yield* p.resume()).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect(
    "reconciles a lost started acknowledgement before sending a batch",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        const faulty = yield* proxy(p.url, {
          rules: [
            {
              match: append("copy/1", "started"),
              fault: "loseResponse",
              once: true,
            },
          ],
        });
        expect((yield* p.run("copy", faulty.url)).code).toBe(1);
        expect(faulty.sent(batch(4))).toEqual([]);
        expect(yield* p.entries).toEqual([
          ...done(0),
          "copy/1 failed",
          "copy/1 started",
        ]);
        expect(yield* p.resume()).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect(
    "blocks a batch the network rejected before it reached ClickHouse",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        const faulty = yield* proxy(p.url, {
          rules: [{ match: batch(4), fault: "close" }],
        });
        const closed = yield* p.run("copy", faulty.url);
        expect(faulty.sent(batch(4))).toEqual([]);
        const attempt = faulty.requests.find(batch(4))!.queryId;
        expect(closed).toEqual({
          code: 1,
          json: {
            error: `copy: Unknown outcome for batch 1 (${attempt}). Automatic retry blocked.`,
          },
        });
        expect(yield* p.entries).toEqual([...done(0), "copy/1 started"]);
        expect(yield* p.ids()).toEqual(range(1, 4));
        // The proxy never forwarded this request.
        yield* p.command("SYSTEM FLUSH LOGS");
        expect(
          yield* p.rows(
            `SELECT toUInt32(count()) AS n FROM system.query_log WHERE query_id='${attempt}'`,
          ),
        ).toEqual([{ n: 0 }]);
        // An empty replica-local log cannot prove the batch never ran.
        expect(
          (yield* p.clickbox(["backfill", "resolve", "copy"])).json.error,
        ).toMatch(/Cannot prove INSERT outcome/);
        expect(yield* p.resume()).toEqual({
          code: 1,
          json: { error: "copy: " + uncertain },
        });
        expect(faulty.sent(batch(4))).toEqual([]);

        // An HTTP error from something between the CLI and ClickHouse is
        // treated the same way, because the client cannot tell who answered.
        const other = yield* project();
        const answered = yield* proxy(other.url, {
          rules: [
            {
              match: batch(7),
              fault: { status: 503, body: "Service Unavailable" },
            },
          ],
        });
        const rejected = yield* other.run("copy", answered.url);
        expect(rejected.code).toBe(1);
        expect(rejected.json.error).toMatch(
          /^copy: Unknown outcome for batch 2 \([0-9a-f-]{36}\)\. Automatic retry blocked\.$/,
        );
        expect(answered.sent(batch(7))).toEqual([]);
        expect(yield* other.entries).toEqual([...done(0, 1), "copy/2 started"]);
        expect(yield* other.ids()).toEqual(range(1, 7));
        expect((yield* other.status()).json).toMatchObject({
          completed: 2,
          state: "blocked",
        });
      }),
  );

  it.effect.skipIf(!createUsers)(
    "records a permission rejection on a batch as failed and lets resume retry it once granted",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        const admin = yield* connect(p.url);
        const user = yield* role(p.url, [
          `SELECT ON ${p.database}.*`,
          `SELECT ON ${p.journal}`,
          `SELECT, INSERT, CREATE TABLE ON ${p.backfills}`,
          "CREATE DATABASE ON clickbox.*",
        ]);
        expect(yield* p.run("copy", user.url)).toEqual({
          code: 1,
          json: {
            error:
              "copy: ClickHouse rejected batch 0 (ACCESS_DENIED). Grant " +
              (yield* missingInsert(p.rows, "id", p.database + ".copies")) +
              " and run the backfill again.",
          },
        });
        expect(yield* p.entries).toEqual(["copy/0 failed", "copy/0 started"]);
        expect(yield* p.ids()).toEqual([]);
        expect((yield* p.status()).json).toEqual({
          name: "copy",
          total: 4,
          completed: 0,
          state: "pending",
        });
        yield* Effect.promise(() =>
          admin.command({
            query: `GRANT INSERT ON ${p.database}.copies TO ${user.name}`,
          }),
        );
        expect(yield* p.resume("copy", user.url)).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));
        expect(yield* p.entries).toEqual([
          "copy/0 failed",
          // The rejected attempt and its retry.
          "copy/0 started",
          ...done(0, 1, 2, 3),
          "copy/verified verified",
        ]);
      }),
  );

  it.effect(
    "never repeats a committed batch whose journal write failed or lost its answer",
    () =>
      Effect.gen(function* () {
        // The succeeded append is rejected: the batch stays uncertain.
        const p = yield* project();
        const rejected = yield* proxy(p.url, {
          rules: [
            {
              match: append("copy/1", "succeeded"),
              fault: { status: 503, body: "Service Unavailable" },
            },
          ],
        });
        const first = yield* p.run("copy", rejected.url);
        expect(first.code).toBe(1);
        expect(first.json.error).toBe(
          `copy: Unknown outcome for batch 1 (${rejected.sent(batch(4))[0]!.queryId}). Automatic retry blocked.`,
        );
        expect(yield* p.entries).toEqual([...done(0), "copy/1 started"]);
        expect(yield* p.ids()).toEqual(range(1, 7));
        expect(yield* p.run()).toEqual({
          code: 1,
          json: { error: "copy: " + uncertain },
        });
        expect(yield* p.ids()).toEqual(range(1, 7));

        // The succeeded append lands but its answer is lost: the CLI reports
        // an unknown outcome, and the next run trusts the journal and goes on.
        const q = yield* project();
        const lost = yield* proxy(q.url, {
          rules: [
            { match: append("copy/1", "succeeded"), fault: "loseResponse" },
          ],
        });
        const second = yield* q.run("copy", lost.url);
        expect(second.code).toBe(1);
        expect(second.json.error).toMatch(
          /^copy: Unknown outcome for batch 1 /,
        );
        expect(lost.sent(append("copy/1", "succeeded"))[0]!.outcome).toBe(
          "lost",
        );
        expect(yield* q.entries).toEqual(done(0, 1));
        expect(yield* q.ids()).toEqual(range(1, 7));
        expect(yield* q.run("copy", lost.url)).toEqual(verified(4));
        expect(lost.sent(batch(4))).toHaveLength(1);
        expect(yield* q.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect(
    "continues after the CLI dies between batches and blocks after it dies mid-batch",
    () =>
      Effect.gen(function* () {
        // Killed after batch 1 is acknowledged, before batch 2 starts.
        const p = yield* project();
        let between!: ReturnType<typeof p.spawned>;
        const faulty = yield* proxy(p.url, {
          rules: [
            {
              match: append("copy/2", "started"),
              fault: {
                holdRequest: () => {
                  between.child.kill("SIGKILL");
                  return never();
                },
              },
            },
          ],
        });
        between = p.spawned(
          ["backfill", "run", "copy", "--ingestion-paused"],
          faulty.url,
        );
        expect(yield* Effect.promise(() => between.exited)).toEqual([
          null,
          "SIGKILL",
        ]);
        expect(yield* p.entries).toEqual(done(0, 1));
        expect(yield* p.ids()).toEqual(range(1, 7));
        expect((yield* p.status()).json).toMatchObject({
          completed: 2,
          state: "paused",
        });
        expect(yield* p.run()).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));

        // Killed while batch 1 is in flight. The statement still commits.
        const q = yield* project();
        let during!: ReturnType<typeof q.spawned>;
        const inFlight = yield* proxy(q.url, {
          rules: [
            {
              match: batch(4),
              fault: {
                holdRequest: async () => {
                  during.child.kill("SIGKILL");
                  await during.exited;
                },
              },
            },
          ],
        });
        during = q.spawned(
          ["backfill", "run", "copy", "--ingestion-paused"],
          inFlight.url,
        );
        yield* Effect.promise(() => during.exited);
        yield* until(() =>
          inFlight.sent(batch(4)).some((seen) => seen.outcome !== "pending"),
        );
        expect(yield* q.entries).toEqual([...done(0), "copy/1 started"]);
        expect(yield* q.ids()).toEqual(range(1, 7));
        expect(yield* q.resume()).toEqual({
          code: 1,
          json: { error: "copy: " + uncertain },
        });
        expect(yield* q.ids()).toEqual(range(1, 7));
      }),
  );

  it.effect(
    "a pause from a second process stops a running job between batches and resume finishes it",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        // Hold the insert inside ClickHouse so system.processes can observe it.
        yield* p.command(
          "CREATE MATERIALIZED VIEW slow ENGINE=Null AS SELECT sleepEachRow(0.9) AS wait FROM copies WHERE id >= 4 AND id < 7",
        );
        const faulty = yield* proxy(p.url);
        const running = p.start(
          ["backfill", "run", "copy", "--ingestion-paused"],
          faulty.url,
        );
        yield* until(() => faulty.sent(batch(4)).length === 1);
        expect(yield* p.status()).toEqual({
          code: 0,
          json: {
            name: "copy",
            total: 4,
            completed: 1,
            state: "running",
          },
        });
        expect(yield* p.clickbox(["backfill", "pause", "copy"])).toEqual({
          code: 0,
          json: {
            name: "copy",
            total: 4,
            completed: 1,
            state: "pause requested",
          },
        });
        // Batch 1 was already in flight, so it finishes before the stop.
        expect(yield* Effect.promise(() => running)).toEqual({
          code: 0,
          json: { name: "copy", total: 4, completed: 2, state: "paused" },
        });
        expect(yield* p.entries).toEqual(["copy.pause pause", ...done(0, 1)]);
        expect(faulty.sent(batch(7))).toEqual([]);
        expect(yield* p.ids()).toEqual(range(1, 7));
        expect(yield* p.run()).toEqual({
          code: 1,
          json: {
            error: "copy: Pause requested. Use backfill resume to continue.",
          },
        });
        expect(yield* p.resume()).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect(
    "computes exact batch bounds for partial, single, empty and near-2^53 ranges",
    () =>
      Effect.gen(function* () {
        const p = yield* project({ apply: false });
        const big = "CREATE TABLE big (id UInt64) ENGINE=MergeTree ORDER BY id";
        const bigCopies =
          "CREATE TABLE big_copies (id UInt64) ENGINE=MergeTree ORDER BY id";
        yield* p.addMigration("big", big + ";\n" + bigCopies);
        yield* p.exec(["migrate", "apply"]);
        const recorder = yield* proxy(p.url);
        const bounds = (table: string) =>
          recorder.requests
            .filter((r) => r.sql.startsWith("INSERT INTO " + table + " SELECT"))
            .map((r) => [r.params.get("param_from"), r.params.get("param_to")]);

        // Four batches, the last one partial.
        expect(yield* p.run("copy", recorder.url)).toEqual(verified(4));
        expect(bounds("copies")).toEqual([
          ["1", "4"],
          ["4", "7"],
          ["7", "10"],
          ["10", "11"],
        ]);
        expect(yield* p.ids()).toEqual(range(1, 11));

        // One batch covering the whole range.
        yield* p.command("TRUNCATE TABLE copies");
        yield* p.writeJob("single", { ...p.spec, batchSize: 100 });
        expect(yield* p.run("single", recorder.url)).toEqual({
          code: 0,
          json: { name: "single", total: 1, completed: 1, state: "verified" },
        });
        expect(bounds("copies").slice(4)).toEqual([["1", "11"]]);
        expect(yield* p.ids()).toEqual(range(1, 11));

        // A range without source rows copies nothing and verifies.
        yield* p.command("TRUNCATE TABLE copies");
        yield* p.writeJob("beyond", {
          ...p.spec,
          from: 100,
          to: 104,
          batchSize: 2,
        });
        expect((yield* p.run("beyond", recorder.url)).json).toMatchObject({
          total: 2,
          completed: 2,
          state: "verified",
        });
        expect(bounds("copies").slice(5)).toEqual([
          ["100", "102"],
          ["102", "104"],
        ]);
        expect(yield* p.ids()).toEqual([]);
        // An empty interval is refused before any write.
        yield* p.writeJob("nothing", { ...p.spec, from: 5, to: 5 });
        expect(yield* p.run("nothing")).toEqual({
          code: 1,
          json: {
            error:
              "nothing: Use distinct tables and a positive range of at most 10,000 batches.",
          },
        });

        // Bounds must be safe integers. The last batch ends at 2^53 - 1, so
        // every bound is exact, and the rows at 2^53 - 1 and above stay out.
        const max = Number.MAX_SAFE_INTEGER;
        const top = BigInt(max);
        yield* p.command(
          `INSERT INTO big SELECT ${top} - 7 + number FROM numbers(10)`,
        );
        const near: Spec = {
          source: "big",
          destination: "big_copies",
          from: max - 7,
          to: max,
          batchSize: 3,
        };
        yield* p.writeJob("near", near);
        expect((yield* p.run("near", recorder.url)).json).toMatchObject({
          total: 3,
          completed: 3,
          state: "verified",
        });
        expect(bounds("big_copies")).toEqual([
          [String(top - 7n), String(top - 4n)],
          [String(top - 4n), String(top - 1n)],
          [String(top - 1n), String(top)],
        ]);
        expect(yield* p.bigIds("big_copies")).toEqual(
          [7n, 6n, 5n, 4n, 3n, 2n, 1n].map((d) => String(top - d)),
        );
        // JSON cannot carry 2^53 exactly, so it is refused instead of rounded.
        yield* p.writeJob("past", near);
        yield* p.file(
          "backfills/past/backfill.json",
          JSON.stringify(near).replace(/"to":\d+/, '"to":9007199254740993'),
        );
        expect(yield* p.run("past")).toEqual({
          code: 1,
          json: { error: "past: Invalid backfill.json" },
        });
      }),
  );

  it.effect(
    "blocks a job whose tables were recreated and resumes once a changed destination is restored",
    () =>
      Effect.gen(function* () {
        const identity =
          "Source or destination table identity changed. Inspect the replacement before planning a new job.";
        const p = yield* project();
        expect(
          (yield* p.run("copy", undefined, "--batches", "1")).json,
        ).toMatchObject({
          completed: 1,
          state: "paused",
        });
        // Same definition, new table UUID.
        yield* p.command("DROP TABLE copies SYNC");
        yield* p.command(
          "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        expect(yield* p.status()).toEqual({
          code: 0,
          json: {
            name: "copy",
            total: 4,
            completed: 1,
            state: "blocked",
            reason: identity,
          },
        });
        expect(yield* p.resume()).toEqual({
          code: 1,
          json: { error: "copy: " + identity },
        });
        expect(yield* p.ids()).toEqual([]);
        expect(yield* p.entries).toEqual(done(0));

        const q = yield* project();
        yield* q.run("copy", undefined, "--batches", "1");
        yield* q.command("DROP TABLE events SYNC");
        yield* q.command(
          "CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* q.command(
          "INSERT INTO events SELECT number + 1 FROM numbers(10)",
        );
        expect((yield* q.status()).json).toMatchObject({
          state: "blocked",
          reason: identity,
        });
        expect(yield* q.run()).toEqual({
          code: 1,
          json: { error: "copy: " + identity },
        });
        expect(yield* q.ids()).toEqual(range(1, 4));

        // A managed change to the destination before verification blocks the
        // job until the original definition is back.
        const r = yield* project();
        yield* r.run("copy", undefined, "--batches", "1");
        yield* r.addMigration(
          "note",
          "ALTER TABLE copies ADD COLUMN note String DEFAULT ''",
        );
        yield* r.exec(["migrate", "apply"]);
        const changed =
          "Schema changed before verification. Restore the original schema before resuming.";
        expect(yield* r.status()).toEqual({
          code: 0,
          json: {
            name: "copy",
            total: 4,
            completed: 1,
            state: "blocked",
            reason: changed,
          },
        });
        expect(yield* r.resume()).toEqual({
          code: 1,
          json: { error: "copy: " + changed },
        });
        yield* r.addMigration("restore", "ALTER TABLE copies DROP COLUMN note");
        const plan = yield* r.exec(["migrate", "plan"]);
        yield* r.exec(["migrate", "apply", "--confirm", plan.confirmation]);
        expect((yield* r.status()).json).toMatchObject({
          completed: 1,
          state: "paused",
        });
        expect(yield* r.resume()).toEqual(verified(4));
        expect(yield* r.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect(
    "keeps the same job in two databases apart in one shared journal",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        // The same project, journal and job, deployed to a second database.
        const second = yield* database;
        expect((yield* p.clickbox(["migrate", "apply"], second.url)).code).toBe(
          0,
        );
        yield* Effect.promise(() =>
          second.client.command({
            query: "INSERT INTO events SELECT number + 1 FROM numbers(10)",
          }),
        );
        const secondIds = Effect.promise(async () => {
          const result = await second.client.query({
            query: "SELECT id FROM copies ORDER BY id",
            format: "JSONEachRow",
          });
          return (await result.json<{ id: number }>()).map((row) => row.id);
        });
        // Block the job in the second database with a lost acknowledgement.
        const faulty = yield* proxy(second.url, {
          rules: [{ match: batch(4), fault: "loseResponse" }],
        });
        expect((yield* p.run("copy", faulty.url)).code).toBe(1);
        expect((yield* p.status("copy", second.url)).json.state).toBe(
          "blocked",
        );
        // The first database is untouched and can be paused and resumed.
        expect(yield* p.status()).toEqual({
          code: 0,
          json: { name: "copy", total: 4, completed: 0, state: "pending" },
        });
        expect(
          (yield* p.run("copy", undefined, "--batches", "1")).json,
        ).toMatchObject({
          completed: 1,
          state: "paused",
        });
        expect(
          (yield* p.clickbox(["backfill", "pause", "copy"])).json.state,
        ).toBe("pause requested");
        expect((yield* p.status("copy", second.url)).json).toEqual({
          name: "copy",
          total: 4,
          completed: 1,
          state: "blocked",
          reason: uncertain,
        });
        expect((yield* p.run()).code).toBe(1);
        expect(yield* p.resume()).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));
        expect(yield* secondIds).toEqual(range(1, 7));
        expect((yield* p.status("copy", second.url)).json.state).toBe(
          "blocked",
        );
        expect(
          yield* p.rows(
            `SELECT database_name AS db, toUInt32(count()) AS n FROM ${p.backfills} GROUP BY db ORDER BY db = currentDatabase()`,
          ),
        ).toEqual([
          { db: second.name, n: 3 },
          { db: p.database, n: 11 },
        ]);
      }),
  );

  it.effect(
    "keeps a running job's fingerprint when unrelated tables and views come and go",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        expect(
          (yield* p.run("copy", undefined, "--batches", "1")).json,
        ).toMatchObject({
          completed: 1,
          state: "paused",
        });
        const other = yield* database;
        const inOther = (query: string) =>
          Effect.promise(() => other.client.command({ query }));
        const paused = {
          code: 0,
          json: { name: "copy", total: 4, completed: 1, state: "paused" },
        };
        // Unmanaged objects in the job's database, including a view over the
        // source, and a view writing into a table in another database.
        yield* p.command(
          "CREATE TABLE scratch (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* p.command("CREATE VIEW peek AS SELECT id FROM events");
        yield* p.command(
          "CREATE MATERIALIZED VIEW mirror ENGINE=MergeTree ORDER BY id AS SELECT id FROM scratch",
        );
        yield* inOther(
          "CREATE TABLE src (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* inOther(
          "CREATE TABLE dst (id UInt32) ENGINE=MergeTree ORDER BY id",
        );
        yield* inOther(
          "CREATE MATERIALIZED VIEW mv TO dst AS SELECT id FROM src",
        );
        expect(yield* p.status()).toEqual(paused);
        expect(yield* p.run("copy", undefined, "--batches", "1")).toEqual({
          code: 0,
          json: { name: "copy", total: 4, completed: 2, state: "paused" },
        });
        for (const query of [
          "DROP VIEW mirror",
          "DROP VIEW peek",
          "DROP TABLE scratch",
        ])
          yield* p.command(query);
        yield* inOther("DROP VIEW mv");
        expect((yield* p.status()).json.state).toBe("paused");
        expect(yield* p.run()).toEqual(verified(4));
        expect(yield* p.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect("refuses a job until its required migration is applied", () =>
    Effect.gen(function* () {
      const p = yield* project({ apply: false });
      yield* p.writeJob("copy", { ...p.spec, requires: p.migration });
      expect(yield* p.run()).toEqual({
        code: 1,
        json: { error: `copy: Apply prerequisite ${p.migration} first.` },
      });
      expect(yield* p.entries).toEqual([]);
      yield* p.exec(["migrate", "apply"]);
      expect(yield* p.run()).toEqual(verified(4));
      expect(yield* p.ids()).toEqual(range(1, 11));
    }),
  );
});
