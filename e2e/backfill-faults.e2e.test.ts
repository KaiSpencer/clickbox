import { Effect } from "effect";
import { expect } from "@effect/vitest";
import {
  append,
  batch,
  copySql,
  done,
  exactCopy,
  never,
  parallelProject,
  project,
  range,
  uncertain,
  verified,
} from "./backfill-jobs.ts";
import { proxy, until } from "./proxy.ts";
import {
  connect,
  createUsers,
  missingInsert,
  role,
  serverTests,
} from "./server.ts";

// Faults are caused between the CLI and a real server, never by editing the
// journal. Each case checks what the operator is told, what the backfill
// journal holds and the exact destination rows.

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
        yield* p.command("SYSTEM FLUSH LOGS query_log");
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
        yield* p.command("SYSTEM FLUSH LOGS query_log");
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

  // The time zone of the first insert is in the journal with the same attempt.
  it.effect(
    "reconciles a lost started acknowledgement of a job that follows the server's days",
    () =>
      Effect.gen(function* () {
        const p = yield* project();
        yield* p.addMigration(
          "days",
          "CREATE TABLE sales (ts DateTime) ENGINE=MergeTree ORDER BY ts;\nCREATE TABLE days (day Date) ENGINE=MergeTree ORDER BY day",
        );
        yield* p.exec(["migrate", "apply"]);
        yield* p.command(
          "INSERT INTO sales SELECT toDateTime('2026-01-01 12:00:00') + 86400 * number FROM numbers(2)",
        );
        const where = "toDate(ts) >= {from:Date} AND toDate(ts) < {to:Date}";
        yield* p.file(
          "backfills/copy/backfill.json",
          JSON.stringify({
            version: 2,
            source: "sales",
            destination: "days",
            strategy: "range",
            range: {
              column: "ts",
              type: "Date",
              toDate: true,
              from: "2026-01-01",
              to: "2026-01-03",
            },
            batchSize: { unit: "day", count: 1 },
          }),
        );
        yield* p.file(
          "backfills/copy/backfill.sql",
          `INSERT INTO days SELECT toDate(ts) AS day FROM sales WHERE ${where}`,
        );
        yield* p.file(
          "backfills/copy/verify.sql",
          `SELECT (SELECT arraySort(groupArray(day)) FROM days WHERE day >= {from:Date} AND day < {to:Date}) = (SELECT arraySort(groupArray(toDate(ts))) FROM sales WHERE ${where}) AS ok`,
        );
        const faulty = yield* proxy(p.url, {
          rules: [
            {
              match: append("copy/v2/insert/0", "started"),
              fault: "loseResponse",
              once: true,
            },
          ],
        });
        expect((yield* p.run("copy", faulty.url)).code).toBe(1);
        expect(faulty.sent(/^INSERT INTO days /)).toEqual([]);
        expect(yield* p.entries).toEqual([
          "copy/v2/insert/0 failed",
          "copy/v2/insert/0 started",
          expect.stringMatching(/^copy\/v2\/zone\/.+ accepted$/),
        ]);
        expect((yield* p.resume()).json).toMatchObject({
          state: "verified",
          completed: 2,
        });
        expect(
          yield* p.rows("SELECT toString(day) AS day FROM days ORDER BY day"),
        ).toEqual([{ day: "2026-01-01" }, { day: "2026-01-02" }]);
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
        yield* p.command("SYSTEM FLUSH LOGS query_log");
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

  // The same three outcomes for a job in the newer format, which has code of its
  // own for them. The tests above use the older one.
  const rangeJob = Effect.gen(function* () {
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
      }),
    );
    return p;
  });
  const checked = (...batches: number[]) => [
    ...batches.map((i) => `copy/v2/check/${i} verified`),
    ...batches.flatMap((i) => [
      `copy/v2/insert/${i} started`,
      `copy/v2/insert/${i} succeeded`,
    ]),
  ];
  // Reads everything and writes the journal, but not the destination.
  const reader = (p: Effect.Success<ReturnType<typeof project>>) =>
    role(p.url, [
      `SELECT ON ${p.database}.*`,
      `SELECT ON ${p.journal}`,
      `SELECT, INSERT, CREATE TABLE ON ${p.backfills}`,
      "CREATE DATABASE ON clickbox.*",
    ]);

  it.effect(
    "names a lost batch of a range job and does not send it again",
    () =>
      Effect.gen(function* () {
        const p = yield* rangeJob;
        const faulty = yield* proxy(p.url, {
          rules: [{ match: batch(4), fault: "loseResponse" }],
        });
        expect(yield* p.run("copy", faulty.url)).toEqual({
          code: 1,
          json: {
            error: `copy: Unknown outcome for batch 1 (${faulty.sent(batch(4))[0]!.queryId}). Automatic retry blocked.`,
          },
        });
        expect(yield* p.entries).toEqual([
          ...checked(0),
          "copy/v2/insert/1 started",
        ]);
        expect((yield* p.resume("copy", faulty.url)).code).toBe(1);
        expect(faulty.sent(batch(4))).toHaveLength(1);
        expect(yield* p.ids()).toEqual(range(1, 7));
      }),
  );

  it.effect.skipIf(!createUsers)(
    "records a refused batch of a range job as failed and sends it again once granted",
    () =>
      Effect.gen(function* () {
        const p = yield* rangeJob;
        const user = yield* reader(p);
        expect(yield* p.run("copy", user.url)).toEqual({
          code: 1,
          json: {
            error:
              "copy: Rejected batch 0. Grant " +
              (yield* missingInsert(p.rows, "id", p.database + ".copies")) +
              " and resume.",
          },
        });
        const refused = ["copy/v2/insert/0 failed", "copy/v2/insert/0 started"];
        expect(yield* p.entries).toEqual(refused);
        expect(yield* p.ids()).toEqual([]);
        const admin = yield* connect(p.url);
        yield* Effect.promise(() =>
          admin.command({
            query: `GRANT INSERT ON ${p.database}.copies TO ${user.name}`,
          }),
        );
        expect(yield* p.resume("copy", user.url)).toMatchObject({
          code: 0,
          json: { completed: 4, state: "verified" },
        });
        expect(yield* p.ids()).toEqual(range(1, 11));
        expect(yield* p.entries).toEqual(
          [...refused, ...checked(0, 1, 2, 3), "copy/verified verified"].sort(),
        );
      }),
  );

  it.effect(
    "never repeats a committed batch of a range job that could not be recorded",
    () =>
      Effect.gen(function* () {
        const recorded = append("copy/v2/insert/1", "succeeded");
        const p = yield* rangeJob;
        const refused = yield* proxy(p.url, {
          rules: [{ match: recorded, fault: { status: 503 } }],
        });
        expect(yield* p.run("copy", refused.url)).toEqual({
          code: 1,
          json: {
            error: `copy: Unknown outcome for batch 1 (${refused.sent(batch(4))[0]!.queryId}). Automatic retry blocked.`,
          },
        });
        expect(yield* p.entries).toEqual([
          ...checked(0),
          "copy/v2/insert/1 started",
        ]);
        expect((yield* p.resume()).code).toBe(1);
        expect(yield* p.ids()).toEqual(range(1, 7));

        // The record is there, only its answer is lost, so the next run goes on.
        const q = yield* rangeJob;
        const lost = yield* proxy(q.url, {
          rules: [{ match: recorded, fault: "loseResponse" }],
        });
        expect((yield* q.run("copy", lost.url)).json.error).toMatch(
          /^copy: Unknown outcome for batch 1 /,
        );
        expect(yield* q.resume("copy", lost.url)).toMatchObject({
          code: 0,
          json: { state: "verified" },
        });
        expect(lost.sent(batch(4))).toHaveLength(1);
        expect(yield* q.ids()).toEqual(range(1, 11));
      }),
  );

  it.effect.each(["older", "newer"])(
    "keeps a refused batch uncertain if that could not be recorded, in the %s format",
    (format) =>
      Effect.gen(function* () {
        if (!createUsers) return;
        const p = yield* format === "older" ? project() : rangeJob;
        const path = format === "older" ? "copy/0" : "copy/v2/insert/0";
        const user = yield* reader(p);
        const net = yield* proxy(user.url, {
          rules: [{ match: append(path, "failed"), fault: { status: 503 } }],
        });
        expect(yield* p.run("copy", net.url)).toEqual({
          code: 1,
          json: {
            error: `copy: Unknown outcome for batch 0 (${net.sent(batch(1))[0]!.queryId}). Automatic retry blocked.`,
          },
        });
        expect(yield* p.entries).toEqual([path + " started"]);
        // Not even with every grant.
        expect((yield* p.resume()).code).toBe(1);
        expect(yield* p.ids()).toEqual([]);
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
});
