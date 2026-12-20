import { spawn } from "node:child_process";
import { join } from "node:path";
import { Effect, Layer, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { cli } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { createUsers, fixtureWith, role, serverTests } from "./server.ts";

// Each case causes a real fault between the CLI and the server, then checks
// what the operator is told, what the journal holds and what ran on the
// server, before recovering to a clean state.

type Target = {
  readonly dir: string;
  readonly migrations: string;
};

type Exit = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  // The last line of stdout: the result, or { error } on failure.
  readonly json: any;
};

// Runs the built CLI as an operator would, from the project directory so it
// reads the private journal from clickbox.config.ts.
const start = (project: Target, url: string, args: ReadonlyArray<string>) => {
  const child = spawn(
    process.execPath,
    [cli, ...args, project.migrations, "--json"],
    { cwd: project.dir, env: { ...process.env, CLICKBOX_URL: url } },
  );
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.resume();
  const done = new Promise<Exit>((resolve) =>
    child.on("close", (code, signal) => {
      const last = stdout.trim().split("\n").at(-1);
      resolve({
        code,
        signal,
        stdout,
        json: last ? JSON.parse(last) : undefined,
      });
    }),
  );
  return { child, done };
};

const clickbox =
  (project: Target, url: string) =>
  (...args: ReadonlyArray<string>) =>
    Effect.promise((signal) => {
      const run = start(project, url, args);
      signal.addEventListener("abort", () => run.child.kill());
      return run.done;
    });

const project = Effect.gen(function* () {
  const project = yield* fixtureWith({ privateJournal: true });
  const events = Effect.map(
    project.rows(
      "SELECT path, phase FROM " +
        project.journal +
        " WHERE database_name = currentDatabase() ORDER BY path, phase",
    ),
    (rows) => rows as Array<{ path: string; phase: string }>,
  );
  return {
    ...project,
    migrate: (url = project.url) => clickbox(project, url),
    // Journal phases recorded for one statement path, sorted by name.
    phases: (path: string) =>
      Effect.map(events, (rows) =>
        rows.filter((row) => row.path === path).map((row) => row.phase),
      ),
    columns: Effect.map(
      project.rows(
        "SELECT name, type FROM system.columns WHERE database = currentDatabase() AND table = 'events' ORDER BY position",
      ),
      (rows) => rows as Array<{ name: string; type: string }>,
    ),
    // Two ALTERs, so recovery has a remaining migration to continue with.
    twoMigrations: Effect.gen(function* () {
      const a = yield* project.addMigration(
        "add_a",
        "ALTER TABLE events ADD COLUMN a String",
      );
      const b = yield* project.addMigration(
        "add_b",
        "ALTER TABLE events ADD COLUMN b String",
      );
      return { a: a + "/migration.sql", b: b + "/migration.sql" };
    }),
  };
});

const ADD_A = /ADD COLUMN a String/;
const ADD_B = /ADD COLUMN b String/;
const unknown = (path: string, attempt: string, reason?: string) =>
  path +
  ": Unknown outcome for attempt " +
  attempt +
  (reason ? " (" + reason + ")" : "") +
  ". Inspect the target before retrying.";
// What ClickHouse answers when it refuses work for lack of memory.
const memory = {
  status: 500,
  body: "Code: 241. DB::Exception: Memory limit (total) exceeded. (MEMORY_LIMIT_EXCEEDED)",
};

serverTests("Migration recovery", (suite) => {
  // Each case has its own database, journal and proxy, so they can overlap.
  suite.layer(Layer.empty, { concurrent: true })("under real faults", (it) => {
    it.effect(
      "a lost DDL acknowledgement blocks apply until resolve proves the change",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const { a, b } = yield* p.twoMigrations;
          const faulty = yield* proxy(p.url, {
            rules: [{ match: ADD_A, fault: "loseResponse", once: true }],
          });
          const migrate = p.migrate(faulty.url);

          const failed = yield* migrate("migrate", "apply");
          const [ddl] = faulty.sent(ADD_A);
          expect(ddl!.outcome).toBe("lost");
          const attempt = ddl!.queryId!;
          expect(failed).toMatchObject({
            code: 1,
            json: { error: unknown(a, attempt) },
          });
          expect(yield* p.phases(a)).toEqual(["started", "unknown"]);
          // ClickHouse committed the change, and nothing after it was sent.
          expect((yield* p.columns).map((c) => c.name)).toEqual(["id", "a"]);
          expect(faulty.sent(ADD_B)).toEqual([]);

          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: { error: unknown(a, attempt) },
          });
          expect((yield* migrate("migrate", "status")).json).toMatchObject({
            blocked: true,
            path: a,
            attempt,
            statements: [
              { state: "applied" },
              { path: a, state: "blocked" },
              { path: b, state: "pending" },
            ],
          });

          expect(yield* migrate("migrate", "resolve", attempt)).toMatchObject({
            code: 0,
            json: { path: a, attempt },
          });
          expect(yield* p.phases(a)).toEqual([
            "started",
            "unknown",
            "verified",
          ]);
          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [b],
          });
          expect(faulty.sent(ADD_A)).toHaveLength(1);
          expect(faulty.sent(ADD_B)).toHaveLength(1);
          expect((yield* p.columns).map((c) => c.name)).toEqual([
            "id",
            "a",
            "b",
          ]);
          const status = (yield* migrate("migrate", "status")).json;
          expect(status).toMatchObject({ applied: 3, pending: 0 });
          expect(status.blocked).toBeUndefined();
        }),
    );

    it.effect(
      "a rejected started record sends no SQL and a plain retry succeeds",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const { a, b } = yield* p.twoMigrations;
          const faulty = yield* proxy(p.url, {
            rules: [{ match: /"phase":"started"/, fault: memory, once: true }],
          });
          const migrate = p.migrate(faulty.url);

          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: {
              error:
                "ClickHouse request failed (MEMORY_LIMIT_EXCEEDED). Check the target and credentials.",
            },
          });
          expect(faulty.sent(ADD_A)).toEqual([]);
          expect(faulty.requests.filter((r) => r.fault)).toMatchObject([
            { forwarded: false, outcome: "answered" },
          ]);
          expect(yield* p.phases(a)).toEqual([]);
          expect((yield* p.columns).map((c) => c.name)).toEqual(["id"]);
          const status = (yield* migrate("migrate", "status")).json;
          expect(status).toMatchObject({ applied: 1, pending: 2 });
          expect(status.blocked).toBeUndefined();

          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [a, b],
          });
          expect(faulty.sent(ADD_A)).toHaveLength(1);
          expect(yield* p.phases(a)).toEqual(["started", "succeeded"]);
        }),
    );

    it.effect(
      "a rejected success record after a committed ALTER needs resolve, not a rerun",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const { a, b } = yield* p.twoMigrations;
          const faulty = yield* proxy(p.url, {
            rules: [
              { match: /"phase":"succeeded"/, fault: memory, once: true },
            ],
          });
          const migrate = p.migrate(faulty.url);

          const failed = yield* migrate("migrate", "apply");
          const attempt = faulty.sent(ADD_A)[0]!.queryId!;
          expect(failed).toMatchObject({
            code: 1,
            json: { error: unknown(a, attempt, "MEMORY_LIMIT_EXCEEDED") },
          });
          // Only the started record exists: the runner does not try to record
          // an unknown outcome after a failed success record.
          expect(yield* p.phases(a)).toEqual(["started"]);
          expect((yield* p.columns).map((c) => c.name)).toEqual(["id", "a"]);

          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: { error: unknown(a, attempt) },
          });
          expect(faulty.sent(ADD_A)).toHaveLength(1);
          expect((yield* migrate("migrate", "resolve", attempt)).code).toBe(0);
          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [b],
          });
          expect(yield* p.phases(a)).toEqual(["started", "verified"]);
          expect(faulty.sent(ADD_A)).toHaveLength(1);
          expect((yield* p.columns).map((c) => c.name)).toEqual([
            "id",
            "a",
            "b",
          ]);
        }),
    );

    it.effect(
      "a lost success record acknowledgement leaves history complete and apply continues",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const { a, b } = yield* p.twoMigrations;
          const faulty = yield* proxy(p.url, {
            rules: [
              {
                match: /"phase":"succeeded"/,
                fault: "loseResponse",
                once: true,
              },
            ],
          });
          const migrate = p.migrate(faulty.url);

          const failed = yield* migrate("migrate", "apply");
          const attempt = faulty.sent(ADD_A)[0]!.queryId!;
          expect(failed).toMatchObject({
            code: 1,
            json: { error: unknown(a, attempt) },
          });
          // The record landed although the CLI never heard back.
          expect(yield* p.phases(a)).toEqual(["started", "succeeded"]);
          const status = (yield* migrate("migrate", "status")).json;
          expect(status).toMatchObject({ applied: 2, pending: 1 });
          expect(status.blocked).toBeUndefined();

          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [b],
          });
          expect(faulty.sent(ADD_A)).toHaveLength(1);
          expect((yield* p.columns).map((c) => c.name)).toEqual([
            "id",
            "a",
            "b",
          ]);
        }),
    );

    it.effect(
      "a rejected success record after a committed seed blocks every apply",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const seed =
            (yield* p.addMigration("seed", "INSERT INTO events VALUES (1)")) +
            "/migration.sql";
          const faulty = yield* proxy(p.url, {
            rules: [
              { match: /"phase":"succeeded"/, fault: memory, once: true },
            ],
          });
          const migrate = p.migrate(faulty.url);

          const failed = yield* migrate("migrate", "apply");
          const attempt = faulty.sent(/INSERT INTO events/)[0]!.queryId!;
          expect(failed).toMatchObject({
            code: 1,
            json: { error: unknown(seed, attempt, "MEMORY_LIMIT_EXCEEDED") },
          });
          expect(yield* p.phases(seed)).toEqual(["started"]);
          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: { error: unknown(seed, attempt) },
          });
          // Gap: resolve cannot prove an INSERT landed, and no command records
          // it. The operator must edit the journal by hand or rebuild the target.
          expect(yield* migrate("migrate", "resolve", attempt)).toMatchObject({
            code: 1,
            json: {
              error:
                seed +
                ": Cannot prove INSERT delivery from schema. Inspect data manually.",
            },
          });
          expect(yield* p.phases(seed)).toEqual(["started"]);
          expect(faulty.sent(/INSERT INTO events/)).toHaveLength(1);
          expect(yield* p.rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
        }),
    );

    it.effect(
      "a CLI killed after ClickHouse commits a statement leaves it unresolved",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const { a, b } = yield* p.twoMigrations;
          const faulty = yield* proxy(p.url, {
            rules: [{ match: ADD_A, fault: "holdResponse", once: true }],
          });
          const run = start(p, faulty.url, ["migrate", "apply"]);
          // ClickHouse has committed the ALTER and the CLI still waits for it.
          const ddl = yield* faulty.held(ADD_A);
          run.child.kill("SIGKILL");
          const killed = yield* Effect.promise(() => run.done);
          expect(killed).toMatchObject({ signal: "SIGKILL", stdout: "" });
          expect(yield* p.phases(a)).toEqual(["started"]);
          expect((yield* p.columns).map((c) => c.name)).toEqual(["id", "a"]);

          const migrate = p.migrate(faulty.url);
          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: { error: unknown(a, ddl.queryId!) },
          });
          expect(
            (yield* migrate("migrate", "resolve", ddl.queryId!)).code,
          ).toBe(0);
          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [b],
          });
          expect(faulty.sent(ADD_A)).toHaveLength(1);
          expect(yield* p.phases(a)).toEqual(["started", "verified"]);
        }),
    );

    it.effect(
      "a statement the server rejects for a reason other than permissions stays blocked",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          yield* p.addMigration(
            "scratch",
            "CREATE TABLE scratch (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          expect((yield* p.migrate()("migrate", "apply")).code).toBe(0);
          yield* p.command("INSERT INTO scratch VALUES (1)");
          const drop =
            (yield* p.addMigration("drop_scratch", "DROP TABLE scratch")) +
            "/migration.sql";
          const b =
            (yield* p.addMigration(
              "add_b",
              "ALTER TABLE events ADD COLUMN b String",
            )) + "/migration.sql";
          const faulty = yield* proxy(p.url);
          // Stands in for the server's 50 GB max_table_size_to_drop guard
          // refusing to drop a large table.
          const guarded = new URL(faulty.url);
          guarded.searchParams.set(
            "clickhouse_setting_max_table_size_to_drop",
            "1",
          );
          const migrate = p.migrate(guarded.href);
          const { confirmation } = (yield* migrate("migrate", "plan")).json;

          const failed = yield* migrate(
            "migrate",
            "apply",
            "--confirm",
            confirmation,
          );
          const [statement] = faulty.sent(/DROP TABLE scratch/);
          const attempt = statement!.queryId!;
          // Gap: a deterministic server rejection is recorded as an unknown
          // outcome, not as failed, so it blocks every later apply.
          expect(failed).toMatchObject({
            code: 1,
            json: {
              error: unknown(
                drop,
                attempt,
                "TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT",
              ),
            },
          });
          expect(yield* p.phases(drop)).toEqual(["started", "unknown"]);
          expect(yield* p.rows("SELECT id FROM scratch")).toEqual([{ id: 1 }]);
          expect(faulty.sent(ADD_B)).toEqual([]);

          // Without the guard the next apply is still blocked.
          const plain = p.migrate(faulty.url);
          expect(yield* plain("migrate", "apply")).toMatchObject({
            code: 1,
            json: { error: unknown(drop, attempt) },
          });
          // Gap: resolve proves only that a change is present, never that a
          // statement did not run.
          expect(yield* plain("migrate", "resolve", attempt)).toMatchObject({
            code: 1,
            json: {
              error:
                drop +
                ": Cannot prove the intended change is present. No history was recorded.",
            },
          });
          // Editing the rejected statement is refused as divergent history.
          const file = join(p.migrations, drop);
          const original = yield* p.fs.readFileString(file);
          yield* p.fs.writeFileString(file, "-- retry\n" + original);
          expect((yield* plain("migrate", "apply")).json.error).toMatch(
            /: History differs\./,
          );
          yield* p.fs.writeFileString(file, original);
          expect(yield* p.phases(drop)).toEqual(["started", "unknown"]);
          expect(faulty.sent(/DROP TABLE scratch/)).toHaveLength(1);

          // The only CLI path today: make the change by hand, then resolve.
          yield* p.command("DROP TABLE scratch");
          expect((yield* plain("migrate", "resolve", attempt)).code).toBe(0);
          expect((yield* plain("migrate", "apply")).json).toEqual({
            applied: [b],
          });
          expect(yield* p.phases(drop)).toEqual([
            "started",
            "unknown",
            "verified",
          ]);
        }),
    );

    it.effect.skipIf(!createUsers)(
      "a scoped user rejected part way through a migration retries only the rest",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const dir = yield* p.addMigration(
            "label_and_seed",
            "ALTER TABLE events ADD COLUMN label String;\nINSERT INTO events VALUES (1, 'one')",
          );
          const [label, seed] = [1, 2].map(
            (i) => dir + "/migration.sql#0000000" + i,
          ) as [string, string];
          const user = yield* role(p.url, [
            "SELECT ON " + p.database + ".*",
            "ALTER ADD COLUMN ON " + p.database + ".events",
            "SELECT, INSERT, CREATE TABLE ON " + p.journal,
            "SELECT ON " + p.backfills,
            "CREATE DATABASE ON clickbox.*",
          ]);
          const faulty = yield* proxy(user.url);
          const migrate = p.migrate(faulty.url);

          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: {
              error:
                seed +
                ": ClickHouse rejected this statement (ACCESS_DENIED). Grant the required permission and retry migrate apply. Missing grant INSERT(id, label) ON " +
                p.database +
                ".events",
            },
          });
          expect(yield* p.phases(label)).toEqual(["started", "succeeded"]);
          expect(yield* p.phases(seed)).toEqual(["failed", "started"]);
          expect(faulty.sent(/INSERT INTO events/)).toMatchObject([
            { outcome: "relayed" },
          ]);
          expect(yield* p.rows("SELECT id FROM events")).toEqual([]);
          const status = (yield* migrate("migrate", "status")).json;
          expect(status.blocked).toBeUndefined();
          expect(status.statements.slice(-2)).toEqual([
            { path: label, state: "applied" },
            { path: seed, state: "pending", rejected: true },
          ]);

          yield* p.command(
            "GRANT INSERT ON " + p.database + ".events TO " + user.name,
          );
          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [seed],
          });
          expect(faulty.sent(/ADD COLUMN label/)).toHaveLength(1);
          expect(faulty.sent(/INSERT INTO events/)).toHaveLength(2);
          expect(yield* p.rows("SELECT id, label FROM events")).toEqual([
            { id: 1, label: "one" },
          ]);
          expect(yield* p.phases(seed)).toEqual([
            "failed",
            "started",
            "started",
            "succeeded",
          ]);
        }),
    );

    it.effect(
      "progress headers keep a long backfill verification alive through an idle gateway",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          yield* p.command(
            "INSERT INTO events SELECT number + 1 FROM numbers(8)",
          );
          const copies = yield* p.addMigration(
            "copies",
            "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
          );
          expect((yield* p.migrate()("migrate", "apply")).code).toBe(0);
          yield* p.fs.makeDirectory(join(p.dir, "backfills", "copy"), {
            recursive: true,
          });
          yield* p.file(
            "backfills/copy/backfill.json",
            JSON.stringify({
              source: "events",
              destination: "copies",
              from: 1,
              to: 9,
              batchSize: 8,
              requires: copies,
            }),
          );
          yield* p.file(
            "backfills/copy/backfill.sql",
            "INSERT INTO copies SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
          );
          // Stands in for a verification that reads a large table: it reads a
          // row every 250 ms for three seconds, reporting progress as it goes.
          // ClickHouse sends progress only as a statement reads blocks of rows.
          // One that waits on a mutation sends none, as the next case shows.
          yield* p.file(
            "backfills/copy/verify.sql",
            "SELECT (SELECT count() FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}) + sum(sleepEachRow(0.25)) = 8 AS ok FROM numbers(12)",
          );
          const gateway = yield* proxy(p.url, { idleMs: 2000 });
          // The CLI asks for a progress header every 10 seconds by default.
          yield* p.migrate(gateway.url)("migrate", "status");
          expect(
            gateway.requests[0]!.params.get(
              "http_headers_progress_interval_ms",
            ),
          ).toBe("10000");
          // The documented URL override shortens it below the idle limit.
          const url = new URL(gateway.url);
          url.searchParams.set(
            "clickhouse_setting_http_headers_progress_interval_ms",
            "100",
          );
          url.searchParams.set("clickhouse_setting_max_block_size", "1");

          const run = yield* p.migrate(url.href)(
            "backfill",
            "run",
            "copy",
            "--ingestion-paused",
          );
          expect(run).toMatchObject({ code: 0, json: { state: "verified" } });
          const [verify] = gateway.sent(/sleepEachRow/);
          expect(verify).toMatchObject({ outcome: "relayed" });
          expect(verify!.params.get("send_progress_in_http_headers")).toBe("1");
          expect(verify!.params.get("http_headers_progress_interval_ms")).toBe(
            "100",
          );
          expect(gateway.requests.map((r) => r.outcome)).not.toContain("cut");
          yield* p.command("SYSTEM FLUSH LOGS");
          const [log] = (yield* p.rows(
            "SELECT query_duration_ms AS ms FROM system.query_log WHERE current_database = currentDatabase() AND type = 'QueryFinish' AND query LIKE '%sleepEachRow(0.25)%' AND query NOT LIKE '%system.query_log%'",
          )) as Array<{ ms: string }>;
          expect(Number(log!.ms)).toBeGreaterThan(2500);
          expect(
            yield* p.rows("SELECT toUInt32(count()) AS n FROM copies"),
          ).toEqual([{ n: 8 }]);
        }),
    );

    it.effect(
      "an idle gateway cuts a synchronous rewrite because it sends no progress",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          yield* p.addMigration(
            "add_n",
            "ALTER TABLE events ADD COLUMN n UInt32",
          );
          expect((yield* p.migrate()("migrate", "apply")).code).toBe(0);
          yield* p.command("INSERT INTO events VALUES (1, 1)");
          const widen =
            (yield* p.addMigration(
              "widen_n",
              "ALTER TABLE events MODIFY COLUMN n UInt64",
            )) + "/migration.sql";
          const gateway = yield* proxy(p.url, { idleMs: 2000 });
          const url = new URL(gateway.url);
          url.searchParams.set(
            "clickhouse_setting_http_headers_progress_interval_ms",
            "100",
          );
          const migrate = p.migrate(url.href);
          const { confirmation } = (yield* p.migrate()("migrate", "plan")).json;
          // Hold the rewrite in ClickHouse until the gateway has given up.
          yield* p.command("SYSTEM STOP MERGES events");
          yield* Effect.addFinalizer(() =>
            Effect.ignore(p.command("SYSTEM START MERGES events")),
          );

          const failed = yield* migrate(
            "migrate",
            "apply",
            "--confirm",
            confirmation,
          );
          const [rewrite] = gateway.sent(/MODIFY COLUMN n UInt64/);
          const attempt = rewrite!.queryId!;
          // Gap: ClickHouse sends no progress while it waits for a mutation,
          // so a rewrite longer than a gateway's idle limit is always cut.
          expect(rewrite).toMatchObject({ outcome: "cut" });
          expect(rewrite!.params.get("mutations_sync")).toBe("1");
          expect(rewrite!.params.get("http_headers_progress_interval_ms")).toBe(
            "100",
          );
          expect(failed).toMatchObject({
            code: 1,
            json: { error: unknown(widen, attempt) },
          });
          expect(yield* p.phases(widen)).toEqual(["started", "unknown"]);

          // The server finishes the statement after the client is gone.
          yield* p.command("SYSTEM START MERGES events");
          yield* Effect.gen(function* () {
            yield* p.command("SYSTEM FLUSH LOGS");
            return yield* p.rows(
              "SELECT 1 FROM system.query_log WHERE query_id = '" +
                attempt +
                "' AND type = 'QueryFinish'",
            );
          }).pipe(
            Effect.repeat({
              until: (rows) => rows.length > 0,
              schedule: Schedule.spaced("100 millis"),
            }),
          );
          const plain = p.migrate(gateway.url);
          expect(yield* plain("migrate", "resolve", attempt)).toMatchObject({
            code: 0,
            json: { path: widen, attempt },
          });
          expect((yield* plain("migrate", "apply")).json).toEqual({
            applied: [],
          });
          expect((yield* p.columns).at(-1)).toEqual({
            name: "n",
            type: "UInt64",
          });
          expect(gateway.sent(/MODIFY COLUMN n UInt64/)).toHaveLength(1);
        }),
    );

    it.effect("CRLF line endings keep an applied migration's checksum", () =>
      Effect.gen(function* () {
        const p = yield* project;
        const dir = yield* p.addMigration(
          "add_a",
          "ALTER TABLE events\n  ADD COLUMN a String",
        );
        const migrate = p.migrate(p.url);
        expect((yield* migrate("migrate", "apply")).code).toBe(0);
        const file = join(p.migrations, dir, "migration.sql");
        const lf = yield* p.fs.readFileString(file);
        yield* p.fs.writeFileString(file, lf.replaceAll("\n", "\r\n"));
        expect(yield* p.fs.readFileString(file)).toContain("\r\n  ADD COLUMN");

        const status = yield* migrate("migrate", "status");
        expect(status).toMatchObject({
          code: 0,
          json: { applied: 2, pending: 0 },
        });
        expect(status.json.blocked).toBeUndefined();
        expect((yield* migrate("migrate", "apply")).json).toEqual({
          applied: [],
        });
        // A change beyond line endings is still divergent.
        yield* p.fs.writeFileString(
          file,
          lf
            .replace("String", "LowCardinality(String)")
            .replaceAll("\n", "\r\n"),
        );
        expect(yield* migrate("migrate", "status")).toMatchObject({
          code: 1,
          json: { error: expect.stringMatching(/: History differs\./) },
        });
      }),
    );

    it.effect(
      "resolve refuses an attempt whose change never reached the server",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const { a, b } = yield* p.twoMigrations;
          // The started record lands but its acknowledgement is lost, so the
          // runner stops before sending the ALTER.
          const faulty = yield* proxy(p.url, {
            rules: [
              { match: /"phase":"started"/, fault: "loseResponse", once: true },
            ],
          });
          const migrate = p.migrate(faulty.url);
          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: {
              error:
                "ClickHouse request failed. Check the target and credentials.",
            },
          });
          expect(faulty.sent(ADD_A)).toEqual([]);
          expect(yield* p.phases(a)).toEqual(["started"]);
          expect((yield* p.columns).map((c) => c.name)).toEqual(["id"]);

          const { attempt } = (yield* migrate("migrate", "status")).json;
          expect(yield* migrate("migrate", "apply")).toMatchObject({
            code: 1,
            json: { error: unknown(a, attempt) },
          });
          expect(yield* migrate("migrate", "resolve", attempt)).toMatchObject({
            code: 1,
            json: {
              error:
                a +
                ": Cannot prove the intended change is present. No history was recorded.",
            },
          });
          expect(yield* p.phases(a)).toEqual(["started"]);
          expect((yield* migrate("migrate", "status")).json).toMatchObject({
            blocked: true,
            attempt,
          });

          // Gap: nothing ran, yet the only CLI path is to make the change by
          // hand and then resolve.
          yield* p.command("ALTER TABLE events ADD COLUMN a String");
          expect((yield* migrate("migrate", "resolve", attempt)).code).toBe(0);
          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [b],
          });
          expect(faulty.sent(ADD_A)).toEqual([]);
        }),
    );
  });
});
