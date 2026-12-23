import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Fiber, Layer, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { cli } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import {
  connect,
  createUsers,
  fixture,
  missingInsert,
  role,
  serverTests,
} from "./server.ts";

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
  const project = yield* fixture;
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

    it.effect("resolves a committed seed by query ID without replay", () =>
      Effect.gen(function* () {
        const p = yield* project;
        const seed =
          (yield* p.addMigration("seed", "INSERT INTO events VALUES (1)")) +
          "/migration.sql";
        const faulty = yield* proxy(p.url, {
          rules: [{ match: /"phase":"succeeded"/, fault: memory, once: true }],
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
        const denied = yield* proxy(p.url, {
          rules: [{ match: /FROM system\.query_log/, fault: memory }],
        });
        expect(
          (yield* p.migrate(denied.url)("migrate", "resolve", attempt)).json
            .error,
        ).toMatch(/Cannot prove INSERT outcome/);
        expect(yield* p.phases(seed)).toEqual(["started"]);
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        expect((yield* migrate("migrate", "resolve", attempt)).code).toBe(0);
        expect(yield* p.phases(seed)).toEqual(["started", "verified"]);
        expect((yield* migrate("migrate", "apply")).json.applied).toEqual([]);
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

    it.effect("a DROP size guard rejection can be retried with approval", () =>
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
        expect(failed.code).toBe(1);
        expect(failed.json.error).toMatch(
          /TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT/,
        );
        expect(yield* p.phases(drop)).toEqual(["failed", "started"]);
        expect(yield* p.rows("SELECT id FROM scratch")).toEqual([{ id: 1 }]);
        expect(faulty.sent(ADD_B)).toEqual([]);
        const plain = p.migrate(faulty.url);
        const plan = yield* plain("migrate", "plan");
        expect(
          (yield* plain(
            "migrate",
            "apply",
            "--confirm",
            plan.json.confirmation,
          )).json.applied,
        ).toEqual([drop, b]);
        expect(faulty.sent(/DROP TABLE scratch/)).toHaveLength(2);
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
                ": ClickHouse rejected this statement (ACCESS_DENIED). Grant the required permission and retry migrate apply. Missing grant " +
                (yield* missingInsert(
                  p.rows,
                  "id, label",
                  p.database + ".events",
                )),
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
          expect((yield* p.migrate(gateway.url)("migrate", "apply")).code).toBe(
            0,
          );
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
          yield* p.command("SYSTEM FLUSH LOGS query_log");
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

          const apply = yield* migrate(
            "migrate",
            "apply",
            "--confirm",
            confirmation,
          ).pipe(Effect.forkChild);
          yield* Effect.sync(
            () => gateway.sent(/MODIFY COLUMN n UInt64/)[0]?.outcome,
          ).pipe(
            Effect.repeat({
              until: (outcome) => outcome === "cut",
              schedule: Schedule.spaced("50 millis"),
            }),
            Effect.timeout("20 seconds"),
          );
          const [rewrite] = gateway.sent(/MODIFY COLUMN n UInt64/);
          // ClickHouse sends no progress while it waits for a mutation,
          // so a rewrite longer than a gateway's idle limit is always cut.
          expect(rewrite).toMatchObject({ outcome: "cut" });
          expect(rewrite!.params.get("mutations_sync")).toBe("1");
          expect(rewrite!.params.get("http_headers_progress_interval_ms")).toBe(
            "100",
          );
          // Apply polls the mutation after the disconnect and records success
          // without reissuing the ALTER once the server finishes.
          yield* p.command("SYSTEM START MERGES events");
          expect(yield* Fiber.join(apply)).toMatchObject({
            code: 0,
            json: { applied: [widen] },
          });
          expect(yield* p.phases(widen)).toEqual(["started", "succeeded"]);
          expect((yield* p.migrate()("migrate", "apply")).json).toEqual({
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

    // Valid offline, and refused by every server version with this setting.
    const TIMES =
      "CREATE TABLE times (id UInt32, at Time) ENGINE=MergeTree ORDER BY id";
    const refusing = (url: string) => {
      const target = new URL(url);
      target.searchParams.set(
        "clickhouse_setting_enable_time_time64_type",
        "0",
      );
      return target.href;
    };
    const rejection =
      ": ClickHouse rejected this statement (ILLEGAL_COLUMN) and created nothing. ";

    it.effect("a rejected CREATE can be corrected and applied", () =>
      Effect.gen(function* () {
        const p = yield* project;
        const dir = yield* p.addMigration("times", TIMES);
        const path = dir + "/migration.sql";
        const faulty = yield* proxy(refusing(p.url));
        const migrate = p.migrate(faulty.url);

        const failed = yield* migrate("migrate", "apply");
        expect(failed.code).toBe(1);
        expect(failed.json.error).toContain(path + rejection);
        expect(failed.json.error).toContain("Time type is not allowed");
        expect(failed.json.error).toContain(
          "Correct the migration or the target, then run migrate apply again.",
        );
        expect(yield* p.phases(path)).toEqual(["failed", "started"]);
        expect((yield* migrate("migrate", "status")).json).toMatchObject({
          pending: 1,
        });

        writeFileSync(
          join(p.migrations, path),
          TIMES.replace("at Time", "at DateTime") + ";\n",
        );
        expect((yield* migrate("migrate", "apply")).json).toEqual({
          applied: [path],
        });
        expect(yield* p.phases(path)).toEqual([
          "failed",
          "started",
          "started",
          "succeeded",
        ]);
      }),
    );

    it.effect(
      "a rejected CREATE after an applied statement asks for a target change",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const dir = yield* p.addMigration(
            "label_and_times",
            "ALTER TABLE events ADD COLUMN label String;\n" + TIMES,
          );
          const [label, times] = [1, 2].map(
            (i) => dir + "/migration.sql#0000000" + i,
          ) as [string, string];
          const failed = yield* p.migrate(refusing(p.url))("migrate", "apply");
          expect(failed.json.error).toContain(times + rejection);
          expect(failed.json.error).toContain(
            "its files cannot change. Correct the target",
          );
          expect(yield* p.phases(label)).toEqual(["started", "succeeded"]);
          expect(yield* p.phases(times)).toEqual(["failed", "started"]);
          // The same files apply once the server accepts the type.
          expect((yield* p.migrate()("migrate", "apply")).json).toEqual({
            applied: [times],
          });
        }),
    );

    it.effect(
      "a rejected CREATE does not promise editable files when the journal is unreadable",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          yield* p.addMigration(
            "label_and_times",
            "ALTER TABLE events ADD COLUMN label String;\n" + TIMES,
          );
          let rejected = false;
          const faulty = yield* proxy(refusing(p.url), {
            rules: [
              {
                match: ({ sql }) => {
                  rejected ||= sql.includes("CREATE TABLE times");
                  return rejected && sql.includes("COLUMNS('^(path|digest");
                },
                fault: memory,
              },
            ],
          });
          const failed = yield* p.migrate(faulty.url)("migrate", "apply");
          expect(failed.json.error).toContain(rejection);
          expect(failed.json.error).toContain(
            "The journal could not be read, so earlier statements in this migration may have run. Correct the target, or change the migration only if none of its statements ran, then run migrate apply again.",
          );
        }),
    );

    it.effect(
      "resolve clears a rejected CREATE from the query log after an unknown outcome",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const path =
            (yield* p.addMigration("times", TIMES)) + "/migration.sql";
          // Older versions always stopped here.
          const faulty = yield* proxy(refusing(p.url), {
            rules: [
              {
                match: /CHECK GRANT SHOW TABLES ON times/,
                fault: memory,
                once: true,
              },
            ],
          });
          const migrate = p.migrate(faulty.url);
          const failed = yield* migrate("migrate", "apply");
          const attempt = faulty.sent(/CREATE TABLE times/)[0]!.queryId!;
          expect(failed.json.error).toBe(
            unknown(path, attempt, "ILLEGAL_COLUMN"),
          );
          expect(yield* p.phases(path)).toEqual(["started", "unknown"]);

          yield* p.command("SYSTEM FLUSH LOGS query_log");
          expect((yield* migrate("migrate", "resolve", attempt)).json).toEqual({
            path,
            attempt,
            rejected: true,
            pinned: false,
          });
          expect(yield* p.phases(path)).toEqual([
            "failed",
            "started",
            "unknown",
          ]);
          expect((yield* p.migrate()("migrate", "apply")).json).toEqual({
            applied: [path],
          });
        }),
    );

    it.effect(
      "a rejected CREATE stays blocked while another table holds its name",
      () =>
        Effect.gen(function* () {
          const p = yield* project;
          const path =
            (yield* p.addMigration("times", TIMES)) + "/migration.sql";
          const context = yield* Effect.context<never>();
          // Another writer takes the name after the preflight checks.
          const faulty = yield* proxy(p.url, {
            rules: [
              {
                match: /^CREATE TABLE times/,
                fault: {
                  holdRequest: () =>
                    Effect.runPromiseWith(context)(
                      p.command("CREATE TABLE times (n UInt8) ENGINE=Memory"),
                    ),
                },
                once: true,
              },
            ],
          });
          const migrate = p.migrate(faulty.url);
          const failed = yield* migrate("migrate", "apply");
          const attempt = faulty.sent(/^CREATE TABLE times/)[0]!.queryId!;
          expect(failed.json.error).toBe(
            unknown(path, attempt, "TABLE_ALREADY_EXISTS"),
          );
          yield* p.command("SYSTEM FLUSH LOGS query_log");
          const blocked = yield* migrate("migrate", "resolve", attempt);
          expect(blocked.code).toBe(1);
          expect(blocked.json.error).toMatch(
            /Cannot prove the intended change is present\. A rejected CREATE can be cleared once times is absent.*No history was recorded\./,
          );
          expect(yield* p.phases(path)).toEqual(["started", "unknown"]);

          yield* p.command("DROP TABLE times SYNC");
          expect(
            (yield* migrate("migrate", "resolve", attempt)).json.rejected,
          ).toBe(true);
          expect((yield* migrate("migrate", "apply")).json).toEqual({
            applied: [path],
          });
        }),
    );

    it.effect("a CREATE that never reached the server stays unknown", () =>
      Effect.gen(function* () {
        const p = yield* project;
        const path = (yield* p.addMigration("times", TIMES)) + "/migration.sql";
        const faulty = yield* proxy(p.url, {
          rules: [
            {
              match: /^CREATE TABLE times/,
              fault: { status: 502, body: "Bad gateway" },
            },
          ],
        });
        const migrate = p.migrate(faulty.url);
        const failed = yield* migrate("migrate", "apply");
        expect(faulty.sent(/^CREATE TABLE times/)).toEqual([]);
        const attempt = faulty.requests.find((r) =>
          r.sql.startsWith("CREATE TABLE times"),
        )!.queryId!;
        expect(failed.json.error).toBe(unknown(path, attempt));
        // An operator can reuse the query ID. Another statement's exception
        // says nothing about this one.
        const client = yield* connect(p.url);
        yield* Effect.flip(
          Effect.tryPromise(() =>
            client.command({
              query: "CREATE TABLE other (n NoSuchType) ENGINE=Memory",
              query_id: attempt,
            }),
          ),
        );
        yield* p.command("SYSTEM FLUSH LOGS query_log");
        expect((yield* migrate("migrate", "resolve", attempt)).code).toBe(1);
        expect(yield* p.phases(path)).toEqual(["started", "unknown"]);
      }),
    );

    it.effect(
      "a lost started acknowledgement is reconciled before dispatch",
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
          expect(yield* p.phases(a)).toEqual(["failed", "started"]);
          expect((yield* migrate("migrate", "apply")).json.applied).toEqual([
            a,
            b,
          ]);
          expect(faulty.sent(ADD_A)).toHaveLength(1);
        }),
    );
  });
});
