import { query } from "clickbox";
import { ClickHouse } from "@clickbox/effect";
import { globSync } from "node:fs";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  Stream,
  Schedule,
  Fiber,
  Context,
  Effect,
  FileSystem,
  Layer,
} from "effect";
import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createClient } from "@clickhouse/client";
import { Database, AnalysisEngine } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { Migrator, apply, inspect } from "@clickbox/migrations";
import { localAnalysis } from "@clickbox/migrations/local";
import { load } from "@clickbox/migrations/source";
import {
  build,
  check,
  migrations,
  root,
  run,
  verifyReplay,
  checkRejections,
  checkSql,
  liveOnly,
} from "./fixtures.ts";
import { verifyAnalysis } from "./compatibility/analysis.ts";
import { join } from "node:path";

class Server extends Context.Service<Server, URL>()("tests/Server") {}
const server = Layer.effect(Server)(
  Effect.gen(function* () {
    const external = process.env.CLICKBOX_E2E_URL;
    if (external !== undefined) return new URL(external);
    yield* run([
      "docker",
      "compose",
      "-f",
      "compose.yaml",
      "up",
      "-d",
      "--wait",
      "clickhouse",
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            "Start Docker with Compose or set CLICKBOX_E2E_URL to a disposable server.",
            { cause },
          ),
      ),
    );
    return new URL("http://default:clickbox@127.0.0.1:18123");
  }),
);

const connect = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => createClient({ url })),
    (client) => Effect.promise(() => client.close()),
  );
const database = Effect.gen(function* () {
  const base = yield* Server;
  const admin = yield* connect(base.href);
  const name = "cb_" + crypto.randomUUID().replaceAll("-", "");
  yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      admin.command({ query: "CREATE DATABASE " + name }),
    ),
    () =>
      Effect.promise(() =>
        admin.command({ query: "DROP DATABASE " + name + " SYNC" }),
      ),
  );
  const url = new URL("/" + name, base).href;
  const client = yield* connect(url);
  return { client, url, db: Database.borrow(client) };
});

layer(Layer.mergeAll(Migrator.layer, NodeServices.layer, server), {
  excludeTestServices: true,
})("ClickHouse Server", (it) => {
  const fixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const migrations = join(dir, "migrations");
    const { url, db } = yield* database;
    const exec = (args: string[], failure?: RegExp) =>
      run(
        [
          "node",
          "../packages/cli/dist/index.js",
          ...args,
          migrations,
          "--json",
        ],
        url,
        failure,
      ).pipe(Effect.map((result) => result && JSON.parse(result.stdout)));
    const command = (sql: string) =>
      Effect.flatMap(Database, (d) => d.command(sql)).pipe(Effect.provide(db));
    const rows = (sql: string) =>
      Effect.flatMap(Database, (d) => d.rows(sql)).pipe(Effect.provide(db));
    const file = (path: string, sql: string) =>
      fs.writeFileString(join(dir, path), sql);
    yield* fs.makeDirectory(join(dir, "schema"));
    const ddl = (columns: string) =>
      file(
        "schema/events.sql",
        "CREATE TABLE events (id UInt32" +
          columns +
          ") ENGINE=MergeTree ORDER BY id",
      );
    yield* ddl("");
    const initial = yield* exec(["migrate", "generate", "initial"]);
    const migration = initial.path.split("/").at(-2) as string;
    yield* exec(["migrate", "apply"]);
    return { url, migration, dir, fs, exec, command, rows, file, ddl };
  });
  it.effect(
    "generates offline, rejects ambiguous renames and binds destructive approval to the reviewed SQL",
    () =>
      Effect.gen(function* () {
        const { ddl, exec, command, rows, fs } = yield* fixture;
        yield* ddl(", label String");
        const added = yield* exec(["migrate", "generate", "add_label"]);
        expect(added.sql).toEqual([
          "ALTER TABLE events ADD COLUMN label String;",
        ]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO events VALUES(1,'value')");
        yield* ddl(", title String");
        yield* exec(["migrate", "generate", "rename"], /Possible rename/);
        yield* exec([
          "migrate",
          "generate",
          "rename",
          "--rename",
          "events.label=title",
        ]);
        yield* exec(["migrate", "apply"]);
        expect(yield* rows("SELECT title FROM events")).toEqual([
          { title: "value" },
        ]);
        yield* ddl("");
        yield* exec(["migrate", "generate", "remove"], /stored values/);
        const removed = yield* exec([
          "migrate",
          "generate",
          "remove",
          "--allow-destructive",
        ]);
        const { confirmation } = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply"], /Destructive/);
        yield* fs.writeFileString(removed.path, "-- edited\n" + removed.sql[0]);
        yield* exec(
          ["migrate", "apply", "--confirm", confirmation],
          /Destructive/,
        );
        const fresh = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply", "--confirm", fresh.confirmation]);
        expect(yield* rows("SELECT * FROM events")).toEqual([{ id: 1 }]);
      }),
  );
  it.effect(
    "blocks drift, accepts an existing column and restores a later deviation without touching unrelated objects",
    () =>
      Effect.gen(function* () {
        const { command, exec, rows } = yield* fixture;
        yield* command("CREATE TABLE external_data (id UInt32) ENGINE=Memory");
        yield* command("ALTER TABLE events ADD COLUMN source String");
        yield* exec(["migrate", "apply"], /drift/);
        yield* exec(["schema", "diff"], /source/);
        const accept = yield* exec(["schema", "accept"]);
        yield* command("ALTER TABLE events ADD COLUMN second String");
        yield* exec(
          ["schema", "accept", "--confirm", accept.confirmation],
          /Stale approval/,
        );
        const multi = yield* exec(["schema", "accept"]);
        expect(multi.sql).toHaveLength(2);
        expect(
          yield* exec(["schema", "accept", "--confirm", multi.confirmation]),
        ).toMatchObject({
          guidance: expect.stringContaining("events"),
          path: expect.stringContaining("accept_drift"),
        });
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
        yield* command("ALTER TABLE events ADD COLUMN accidental UInt32");
        const restore = yield* exec(["schema", "restore"]);
        yield* exec(
          ["schema", "restore", "--confirm", restore.confirmation],
          /allow-destructive/,
        );
        yield* exec([
          "schema",
          "restore",
          "--allow-destructive",
          "--confirm",
          restore.confirmation,
        ]);
        expect((yield* exec(["schema", "diff"])).changes).toEqual([]);
        expect(yield* rows("EXISTS TABLE external_data")).toEqual([
          { result: 1 },
        ]);
      }),
  );
  it.effect(
    "development push rejects stale previews and leaves history untouched",
    () =>
      Effect.gen(function* () {
        const { exec, ddl } = yield* fixture;
        yield* ddl(", label String");
        const preview = yield* exec(["schema", "push"]);
        yield* ddl(", category String");
        yield* exec(
          ["schema", "push", "--confirm", preview.confirmation],
          /Stale/,
        );
        const fresh = yield* exec(["schema", "push"]);
        yield* exec(["schema", "push", "--confirm", fresh.confirmation]);
        expect((yield* exec(["migrate", "status"])).applied).toBe(1);
        yield* exec(["schema", "diff"], /category/);
      }),
  );
  it.effect(
    "rebases only unpublished changes and generates forward reversals",
    () =>
      Effect.gen(function* () {
        const { exec, fs, dir, ddl, file, migration } = yield* fixture;
        const branch = "20200101000000_branch";
        yield* fs.makeDirectory(join(dir, "migrations", branch));
        yield* file(
          "migrations/" + branch + "/migration.sql",
          "ALTER TABLE events ADD COLUMN label String;",
        );
        yield* ddl(", label String");
        yield* exec(["migrate", "plan"], /History differs/);
        const preview = yield* exec(["migrate", "rebase", branch]);
        const moved = yield* exec([
          "migrate",
          "rebase",
          branch,
          "--confirm",
          preview.confirmation,
        ]);
        expect(moved.path.split("/").at(-1) > migration).toBe(true);
        yield* exec(["migrate", "apply"]);
        const reversal = yield* exec([
          "migrate",
          "revert",
          moved.path.split("/").at(-1),
          "--allow-destructive",
        ]);
        expect(reversal.sql).toEqual(["ALTER TABLE events DROP COLUMN label;"]);
        yield* exec(
          ["migrate", "rebase", migration],
          /History differs|trusted target/,
        );
      }),
  );
  it.effect(
    "recovers lost DDL acknowledgements only if the exact schema transition is visible",
    () =>
      Effect.gen(function* () {
        const { exec, rows, command } = yield* fixture;
        const [attempt] = (yield* rows(
          "SELECT toString(attempt) AS id FROM clickbox.migrations WHERE database_name=currentDatabase() LIMIT 1",
        )) as { id: string }[];
        yield* command(
          "ALTER TABLE clickbox.migrations DELETE WHERE attempt='" +
            attempt!.id +
            "' AND phase='succeeded' SETTINGS mutations_sync=1",
        );
        expect(yield* exec(["migrate", "status"])).toMatchObject({
          blocked: true,
          statements: [expect.objectContaining({ state: "blocked" })],
          attempt: attempt!.id,
        });
        yield* exec(["migrate", "apply"], /Unknown outcome/);
        yield* exec(["migrate", "resolve", "wrong"], /exact unresolved/);
        yield* command("ALTER TABLE events ADD COLUMN extra String");
        yield* exec(["migrate", "resolve", attempt!.id], /Cannot prove/);
        yield* command("ALTER TABLE events DROP COLUMN extra");
        yield* exec(["migrate", "resolve", attempt!.id]);
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
      }),
  );
  const backfillFixture = Effect.gen(function* () {
    const f = yield* fixture;
    const { command, file, exec, fs, dir } = f;
    yield* command("INSERT INTO events VALUES (1),(2),(3)");
    yield* file(
      "schema/copies.sql",
      "CREATE TABLE copies (id UInt32) ENGINE=Memory",
    );
    const create = yield* exec(["migrate", "generate", "copies"]);
    yield* fs.makeDirectory(join(dir, "backfills", "copy"), {
      recursive: true,
    });
    const spec = {
      source: "events",
      destination: "copies",
      from: 1,
      to: 4,
      batchSize: 2,
      requires: create.path.split("/").at(-2),
    };
    yield* file("backfills/copy/backfill.json", JSON.stringify(spec));
    yield* file(
      "backfills/copy/backfill.sql",
      "INSERT INTO copies SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
    );
    yield* file(
      "backfills/copy/verify.sql",
      "SELECT count()=3 AS ok FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}",
    );
    return { ...f, spec };
  });
  it.effect(
    "stops at a backfill gate, resumes verified batches once and unlocks the next migration",
    () =>
      Effect.gen(function* () {
        const { exec, fs, file, rows, spec } = yield* backfillFixture;
        const next = yield* exec(["migrate", "create", "finish"]);
        yield* fs.writeFileString(
          next.path,
          "ALTER TABLE events ADD COLUMN done UInt8",
        );
        yield* fs.writeFileString(
          next.path.replace("migration.sql", "requires.json"),
          JSON.stringify({ backfill: "copy" }),
        );
        yield* exec(
          ["backfill", "run", "copy", "--ingestion-paused"],
          /prerequisite/,
        );
        expect((yield* exec(["migrate", "plan"])).blocker.job).toBe("copy");
        yield* exec(["migrate", "apply"], /Waiting for verified/);
        yield* exec(["backfill", "run", "copy"], /Pause ingestion/);
        yield* exec(["backfill", "pause", "copy"]);
        expect((yield* exec(["backfill", "pause", "copy"])).state).toBe(
          "pause requested",
        );
        yield* exec(
          ["backfill", "run", "copy", "--ingestion-paused"],
          /Pause requested/,
        );
        expect(
          yield* exec([
            "backfill",
            "resume",
            "copy",
            "--ingestion-paused",
            "--batches",
            "1",
          ]),
        ).toMatchObject({ completed: 1, state: "paused" });
        yield* file(
          "backfills/copy/backfill.json",
          JSON.stringify({ ...spec, to: 5 }),
        );
        yield* exec(
          ["backfill", "resume", "copy", "--ingestion-paused"],
          /changed job/,
        );
        yield* file("backfills/copy/backfill.json", JSON.stringify(spec));
        expect(
          (yield* exec(["backfill", "resume", "copy", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
        expect(
          (yield* exec(["backfill", "run", "copy", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
        expect(yield* rows("SELECT id FROM copies ORDER BY id")).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
        ]);
        expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(1);
      }),
  );
  it.effect(
    "ignores unused source columns and reverifies positional destination changes without reinserting",
    () =>
      Effect.gen(function* () {
        const { exec, fs, rows } = yield* backfillFixture;
        yield* exec(["migrate", "apply"]);
        yield* exec(["backfill", "run", "copy", "--ingestion-paused"]);
        const first = yield* exec(["migrate", "create", "change"]);
        yield* fs.writeFileString(
          first.path,
          "ALTER TABLE events ADD COLUMN changed UInt8",
        );
        const safe = yield* exec(["migrate", "create", "safe"]);
        yield* fs.writeFileString(
          safe.path,
          "CREATE TABLE safe (id UInt32) ENGINE=Memory",
        );
        yield* fs.writeFileString(
          safe.path.replace("migration.sql", "requires.json"),
          JSON.stringify({ backfill: "copy" }),
        );
        expect((yield* exec(["migrate", "plan"])).blocker).toBeUndefined();
        expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(2);
        const alter = yield* exec(["migrate", "create", "destination"]);
        yield* fs.writeFileString(
          alter.path,
          "ALTER TABLE copies ADD COLUMN note String",
        );
        const next = yield* exec(["migrate", "create", "finish"]);
        yield* fs.writeFileString(
          next.path,
          "CREATE TABLE finished (id UInt32) ENGINE = Memory",
        );
        yield* fs.writeFileString(
          next.path.replace("migration.sql", "requires.json"),
          JSON.stringify({ backfill: "copy" }),
        );
        expect((yield* exec(["migrate", "plan"])).blocker.reason).toContain(
          "Reverify",
        );
        yield* exec(["migrate", "apply"], /Waiting for verified/);
        expect(yield* rows("SHOW TABLES LIKE 'finished'")).toEqual([]);
        expect(yield* exec(["backfill", "status", "copy"])).toMatchObject({
          completed: 2,
          state: "needs verification",
        });
        yield* exec(["backfill", "reverify", "copy", "--ingestion-paused"]);
        expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(1);
        expect(yield* rows("SELECT id FROM copies ORDER BY id")).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
        ]);
      }),
  );
  it.effect(
    "does not repeat a committed batch with a lost acknowledgement",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows } = yield* backfillFixture;
        yield* exec(["migrate", "apply"]);
        yield* exec([
          "backfill",
          "run",
          "copy",
          "--ingestion-paused",
          "--batches",
          "1",
        ]);
        const [attempt] = (yield* rows(
          "SELECT toString(attempt) AS id FROM clickbox.backfills WHERE database_name=currentDatabase() LIMIT 1",
        )) as { id: string }[];
        yield* command(
          "ALTER TABLE clickbox.backfills DELETE WHERE attempt='" +
            attempt!.id +
            "' AND phase='succeeded' SETTINGS mutations_sync=1",
        );
        yield* exec(
          ["backfill", "resume", "copy", "--ingestion-paused"],
          /Uncertain batch/,
        );
        expect(yield* rows("SELECT id FROM copies ORDER BY id")).toEqual([
          { id: 1 },
          { id: 2 },
        ]);
      }),
  );
  it.effect(
    "replays external contracts without taking ownership and detects later incompatibility",
    () =>
      Effect.gen(function* () {
        const { exec, command, file, rows } = yield* fixture;
        yield* command("CREATE TABLE upstream (id UInt32) ENGINE=Memory");
        yield* exec(["schema", "pull", "--external", "--table", "upstream"]);
        yield* file(
          "schema/view.sql",
          "CREATE MATERIALIZED VIEW feed TO events AS SELECT id FROM upstream",
        );
        const generated = yield* exec(["migrate", "generate", "feed"]);
        expect(generated.sql).toHaveLength(1);
        yield* exec(["migrate", "check"]);
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO upstream VALUES (5)");
        expect(yield* rows("SELECT id FROM events")).toEqual([{ id: 5 }]);
        yield* command("ALTER TABLE upstream ADD COLUMN label String");
        yield* exec(["migrate", "apply"], /External schema changed/);
        yield* exec(
          ["schema", "pull", "--external", "--table", "upstream"],
          /Confirm replacement/,
        );
        yield* file(
          "schema/upstream.sql",
          "CREATE TABLE upstream (id UInt32) ENGINE=Memory",
        );
        yield* exec(["migrate", "generate", "claim"], /external table/);
      }),
  );
  it.effect(
    "generates and verifies a count pipeline over closed batches with historical and new inserts",
    () =>
      Effect.gen(function* () {
        const { exec, command, file, rows } = yield* fixture;
        yield* command("INSERT INTO events VALUES (1),(1),(2),(3)");
        yield* file(
          "schema/analytics.sql",
          "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS n FROM events GROUP BY id; CREATE TABLE totals (id UInt32,n UInt64) ENGINE=Memory",
        );
        yield* exec(["migrate", "generate", "aggregate"]);
        yield* exec(["migrate", "apply", "--preview"], /Unexpected/);
        yield* exec(["migrate", "apply"]);
        yield* exec([
          "backfill",
          "create",
          "totals",
          "--view",
          "counts",
          "--from",
          "1",
          "--to",
          "4",
          "--batch-size",
          "2",
        ]);
        expect((yield* exec(["backfill", "plan", "totals"])).total).toBe(2);
        expect(
          (yield* exec(["backfill", "run", "totals", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
        yield* command("ALTER TABLE events ADD COLUMN unrelated String");
        const accept = yield* exec(["schema", "accept"]);
        yield* exec(["schema", "accept", "--confirm", accept.confirmation]);
        yield* file(
          "schema/events.sql",
          "CREATE TABLE events (id UInt32, unrelated String) ENGINE=MergeTree ORDER BY id",
        );
        expect((yield* exec(["backfill", "status", "totals"])).state).toBe(
          "verified",
        );
        yield* command("INSERT INTO events (id) VALUES (4),(4)");
        expect(
          yield* rows("SELECT id,toUInt32(n) AS n FROM totals ORDER BY id"),
        ).toEqual([
          { id: 1, n: 2 },
          { id: 2, n: 1 },
          { id: 3, n: 1 },
          { id: 4, n: 2 },
        ]);
        yield* file(
          "schema/analytics.sql",
          "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, sum(id) AS n FROM events GROUP BY id; CREATE TABLE totals (id UInt32,n UInt64) ENGINE=Memory",
        );
        yield* exec(
          ["migrate", "generate", "change"],
          /View transformation changed/,
        );
        const preview = yield* exec([
          "migrate",
          "generate",
          "change",
          "--preserve-history",
          "--preview",
        ]);
        expect(preview.sql[0]).toBe("DROP VIEW counts;");
        yield* exec([
          "migrate",
          "generate",
          "change",
          "--preserve-history",
          "--allow-destructive",
        ]);
        const plan = yield* exec(["migrate", "plan"]);
        yield* exec(["migrate", "apply"], /Destructive/);
        expect(plan.statements[0].warning).toContain("Pause ingestion");
        yield* exec(["migrate", "apply", "--confirm", plan.confirmation]);
        yield* command("INSERT INTO events (id) VALUES (5),(5)");
        expect(
          yield* rows("SELECT id,toUInt32(n) AS n FROM totals ORDER BY id"),
        ).toEqual([
          { id: 1, n: 2 },
          { id: 2, n: 1 },
          { id: 3, n: 1 },
          { id: 4, n: 2 },
          { id: 5, n: 10 },
        ]);
        expect((yield* exec(["migrate", "apply"])).applied).toEqual([]);
      }),
  );
  it.effect(
    "verification failures retry only the check and never duplicate acknowledged batches",
    () =>
      Effect.gen(function* () {
        const { exec, file, rows, command } = yield* backfillFixture;
        yield* exec(["migrate", "apply"]);
        yield* file(
          "backfills/copy/verify.sql",
          "SELECT count()=2 AS ok FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}",
        );
        for (let i = 0; i < 2; i++)
          yield* exec(
            ["backfill", "run", "copy", "--ingestion-paused"],
            /Verification failed/,
          );
        expect(yield* rows("SELECT id FROM copies ORDER BY id")).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
        ]);
        yield* command("TRUNCATE TABLE copies");
        yield* command("INSERT INTO copies VALUES(1),(2)");
        expect(
          (yield* exec(["backfill", "resume", "copy", "--ingestion-paused"]))
            .state,
        ).toBe("verified");
      }),
  );
  it.effect(
    "blocks circular prerequisites before dispatch and protects nonempty destinations",
    () =>
      Effect.gen(function* () {
        const { exec, fs, dir, spec, file, command, rows } =
          yield* backfillFixture;
        yield* file(
          "migrations/" + spec.requires + "/requires.json",
          JSON.stringify({ backfill: "copy" }),
        );
        yield* exec(["migrate", "apply"], /cyclic prerequisite/);
        expect(yield* rows("EXISTS TABLE copies")).toEqual([{ result: 0 }]);
        yield* fs.remove(
          join(dir, "migrations", spec.requires, "requires.json"),
        );
        yield* exec(["migrate", "apply"]);
        yield* command("INSERT INTO copies VALUES (9)");
        yield* exec(
          ["backfill", "run", "copy", "--ingestion-paused"],
          /empty isolated/,
        );
      }),
  );
  it.effect(
    "adopts selected objects without touching rows and recreates the pipeline elsewhere",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped();
        const dir = join(temp, "migrations");
        const source = yield* database;
        const clone = yield* database;
        const drift = yield* database;
        const second = yield* database;
        const cli = (url: string, args: string[], failure?: RegExp) =>
          run(
            [
              "node",
              "../packages/cli/dist/index.js",
              "migrate",
              ...args,
              dir,
              "--json",
            ],
            url,
            failure,
          ).pipe(Effect.map((result) => result && JSON.parse(result.stdout)));
        const setup = Effect.gen(function* () {
          const db = yield* Database;
          yield* db.command(
            "CREATE TABLE events (id UInt32, country String) ENGINE=MergeTree ORDER BY id",
          );
          yield* db.command(
            "CREATE TABLE totals (country String,n UInt64) ENGINE=Memory",
          );
          yield* db.command(
            "CREATE MATERIALIZED VIEW counts TO totals AS SELECT country,count() AS n FROM events GROUP BY country",
          );
          yield* db.command("INSERT INTO events VALUES (1,'GB'),(2,'GB')");
        });
        const totals = Effect.flatMap(Database, (db) =>
          db.rows(
            "SELECT country,toUInt32(sum(n)) AS n FROM totals GROUP BY country",
          ),
        );
        yield* setup.pipe(Effect.provide(source.db));
        yield* setup.pipe(Effect.provide(second.db));
        yield* setup.pipe(Effect.provide(drift.db));
        yield* Effect.flatMap(Database, (db) =>
          db.command("ALTER TABLE events ADD COLUMN extra String"),
        ).pipe(Effect.provide(drift.db));
        yield* Effect.flatMap(Database, (db) =>
          db.command("CREATE VIEW unrelated AS SELECT 1"),
        ).pipe(Effect.provide(source.db));
        yield* cli(source.url, ["adopt"], /unrelated/);
        yield* Effect.flatMap(Database, (db) =>
          db.command(
            "CREATE TABLE logs (id UInt32) ENGINE=MergeTree PARTITION BY id ORDER BY id",
          ),
        ).pipe(Effect.provide(source.db));
        yield* cli(source.url, ["adopt", "--table", "logs"], /logs:.*--table/);
        yield* cli(
          source.url,
          ["adopt", "--table", "counts"],
          /Include dependency/,
        );
        expect(yield* fs.readDirectory(temp)).toEqual([]);
        const capture = yield* cli(source.url, [
          "adopt",
          "--table",
          "events",
          "--table",
          "totals",
          "--table",
          "counts",
        ]);
        expect(capture.objects).toEqual(["events", "totals", "counts"]);
        expect((yield* fs.readDirectory(join(temp, "schema"))).sort()).toEqual([
          "counts.sql",
          "events.sql",
          "totals.sql",
        ]);
        const baseline = yield* fs.readFileString(join(dir, capture.baseline));
        expect(baseline).not.toContain("INSERT");
        expect(baseline).not.toContain("cb_");
        expect((yield* cli(source.url, ["status"])).pending).toBe(3);
        yield* cli(source.url, ["plan"], /adopt --apply/);
        yield* cli(source.url, ["apply"], /adopt --apply/);
        const external = join(temp, "external");
        yield* fs.makeDirectory(external);
        yield* fs.writeFileString(
          join(external, "upstream.sql"),
          "CREATE TABLE upstream (id UInt32) ENGINE=Memory",
        );
        yield* cli(second.url, ["adopt", "--apply"], /External schema changed/);
        expect((yield* cli(second.url, ["status"])).applied).toBe(0);
        yield* fs.remove(external, { recursive: true });
        expect((yield* cli(second.url, ["adopt", "--apply"])).recorded).toBe(
          true,
        );
        expect((yield* cli(second.url, ["apply"])).applied).toEqual([]);
        expect(yield* totals.pipe(Effect.provide(second.db))).toEqual([
          { country: "GB", n: 2 },
        ]);
        yield* cli(source.url, ["adopt"], /History already exists/);
        yield* cli(
          drift.url,
          ["adopt", "--apply"],
          /events: Live definition differs/,
        );
        expect((yield* cli(drift.url, ["status"])).applied).toBe(0);
        yield* cli(clone.url, ["adopt", "--apply"], /Missing or invisible/);
        for (let i = 0; i < 2; i++)
          expect((yield* cli(source.url, ["adopt", "--apply"])).recorded).toBe(
            true,
          );
        expect((yield* cli(source.url, ["apply"])).applied).toEqual([]);
        expect(yield* totals.pipe(Effect.provide(source.db))).toEqual([
          { country: "GB", n: 2 },
        ]);
        expect((yield* cli(clone.url, ["apply"])).applied).toHaveLength(3);
        expect(yield* totals.pipe(Effect.provide(clone.db))).toEqual([]);
        yield* Effect.flatMap(Database, (db) =>
          db.command("INSERT INTO events VALUES (3,'DE')"),
        ).pipe(Effect.provide(clone.db));
        expect(yield* totals.pipe(Effect.provide(clone.db))).toEqual([
          { country: "DE", n: 1 },
        ]);
        const change = yield* cli(source.url, ["create", "add_region"]);
        yield* fs.writeFileString(
          change.path,
          "ALTER TABLE events ADD COLUMN region String",
        );
        expect((yield* cli(source.url, ["apply"])).applied).toHaveLength(1);
        expect((yield* cli(source.url, ["status"])).applied).toBe(4);
      }),
  );
  it.effect(
    "plans and applies a project-scoped aggregate pipeline without replaying history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const { url, db } = yield* database;
        const cli = (action: string, ...args: string[]) =>
          run(
            [
              "node",
              "../packages/cli/dist/index.js",
              "migrate",
              action,
              ...args,
              dir,
              "--json",
            ],
            action === "check" ? undefined : url,
          ).pipe(Effect.map((result) => JSON.parse(result!.stdout)));
        const { id } = yield* cli("init");
        expect(yield* cli("init")).toMatchObject({ id });
        const { path } = yield* cli("create", "initial");
        const sql = `
      -- café; semicolons in comments and strings
      CREATE TABLE events (id UInt32) ENGINE=MergeTree ORDER BY id;
      ALTER TABLE events ADD COLUMN country String;
      INSERT INTO events VALUES (1,'GB;');
      CREATE TABLE totals (country String, n UInt64) ENGINE=Memory;
      CREATE MATERIALIZED VIEW mv TO totals AS SELECT country, count() AS n FROM events GROUP BY country;
      INSERT INTO events VALUES (2,'GB;'),(3,'GB;');
      INSERT INTO events VALUES (4,'GB;');
    `;
        yield* fs.writeFileString(path, sql);
        expect(yield* cli("check")).toEqual({ replayed: 7 });
        const plan = yield* cli("plan");
        expect(plan.pending).toBe(7);
        expect(plan.statements[4]).toMatchObject({
          target: "mv",
          backfill: { source: "events", destination: "totals" },
        });
        const rows = (query: string) =>
          Effect.flatMap(Database, (db) => db.rows(query)).pipe(
            Effect.provide(db),
          );
        expect(yield* rows("EXISTS TABLE events")).toEqual([{ result: 0 }]);
        const rejected = (pattern: RegExp) =>
          run(
            ["node", "../packages/cli/dist/index.js", "migrate", "apply", dir],
            url,
            pattern,
          );
        yield* fs.writeFileString(path, sql + "DROP TABLE events;");
        yield* rejected(/migration.sql#00000008/);
        expect(yield* rows("EXISTS TABLE events")).toEqual([{ result: 0 }]);
        yield* fs.writeFileString(path, sql);
        expect((yield* cli("apply")).applied).toHaveLength(7);
        const identity = join(dir, ".clickbox.json");
        yield* fs.remove(identity);
        yield* rejected(/Missing project ID/);
        yield* fs.writeFileString(identity, "{}");
        yield* rejected(/Restore the committed project UUID/);
        yield* fs.writeFileString(identity, JSON.stringify({ id }));
        expect(yield* cli("status")).toMatchObject({ applied: 7, pending: 0 });
        expect(yield* cli("apply")).toEqual({ applied: [] });
        expect(
          yield* rows(
            "SELECT country, toUInt32(sum(n)) AS total FROM totals GROUP BY country",
          ),
        ).toEqual([{ country: "GB;", total: 3 }]);
        yield* fs.writeFileString(path, sql + "-- changed");
        yield* run(
          ["node", "../packages/cli/dist/index.js", "migrate", "apply", dir],
          url,
          /History differs/,
        );
      }),
  );
  it.effect(
    "clickbox check returns matching live and offline JSON without writing to ClickHouse",
    () =>
      Effect.gen(function* () {
        const { url, db } = yield* database;
        yield* Effect.gen(function* () {
          // An empty live database must fail even though local migrations are valid.
          const missing = yield* checkSql(
            "live",
            url,
            1,
            "queries/get_events.sql",
          );
          expect(missing).toMatchObject({
            checked: 1,
            errors: 1,
            diagnostics: [
              {
                file: "queries/get_events.sql",
                code: "CB1003",
                message: "UNKNOWN_TABLE",
              },
            ],
          });
          yield* apply(migrations);
          const target = yield* Database;
          const counts = target.rows(
            "SELECT (SELECT count() FROM events) AS events_count, (SELECT count() FROM _clickbox_migrations) AS journal_count",
          );
          const before = yield* counts;
          const valid = globSync(["queries/**/*.sql", "commands/**/*.sql"], {
            cwd: root,
          });
          const rejected = globSync("compatibility/rejected/*.sql", {
            cwd: root,
          }).sort();
          const reports = [];
          for (const mode of ["offline", "live"] as const) {
            expect(yield* checkSql(mode, url, 0)).toEqual({
              version: 1,
              mode,
              project: "tsconfig.json",
              checked: valid.length,
              errors: 0,
              diagnostics: [],
            });
            const project = "tsconfig.rejections.json";
            const report = yield* checkSql(mode, url, 1, "-p", project);
            expect(report).toEqual({
              version: 1,
              mode,
              project,
              checked: rejected.length,
              errors: rejected.length,
              diagnostics: rejected.map((file) =>
                expect.objectContaining({
                  file,
                  severity: "error",
                  code: expect.stringMatching(/^CB1[0-9]{3}$/),
                  message: expect.any(String),
                }),
              ),
            });
            expect(report.diagnostics).toContainEqual({
              file: "compatibility/rejected/unknown.sql",
              code: "CB1003",
              severity: "error",
              message: "UNKNOWN_IDENTIFIER",
            });
            expect(report.diagnostics).toContainEqual(
              expect.objectContaining({
                file: "compatibility/rejected/insert-type.sql",
                code: "CB1002",
                message: "events.id expects UInt64, got String",
              }),
            );
            reports.push(
              report.diagnostics.map(
                ({ file, code }: { file: string; code: string }) => ({
                  file,
                  code,
                }),
              ),
            );
          }
          expect(reports[1]).toEqual(reports[0]);
          expect(yield* counts).toEqual(before);
        }).pipe(Effect.provide(db));
      }),
  );
  if (
    !process.env.CLICKBOX_E2E_URL ||
    process.env.CLICKBOX_E2E_FIXTURE_USERS === "1"
  )
    it.effect(
      "retries direct permission rejections without duplicating earlier writes",
      () =>
        Effect.gen(function* () {
          const { url, exec, fs, rows, dir } = yield* fixture;
          const restricted = new URL(url);
          restricted.username = "cb_deployer";
          const denied = () =>
            run(
              [
                "node",
                "../packages/cli/dist/index.js",
                "migrate",
                "apply",
                join(dir, "migrations"),
                "--json",
              ],
              restricted.href,
              /Grant the required permission/,
            );
          for (const [name, sql] of [
            ["insert_row", "INSERT INTO events VALUES (1)"],
            ["add_label", "ALTER TABLE events ADD COLUMN label String"],
          ] as const) {
            const { path } = yield* exec(["migrate", "create", name]);
            yield* fs.writeFileString(path, sql);
            yield* denied();
            if (name === "add_label")
              yield* fs.writeFileString(path, sql.replace("label", "memo"));
            yield* denied();
            expect(
              (yield* exec(["migrate", "status"])).statements.at(-1),
            ).toMatchObject({ state: "pending", rejected: true });
            expect((yield* exec(["migrate", "apply"])).applied).toHaveLength(1);
          }
          expect(yield* rows("SELECT id FROM events")).toEqual([{ id: 1 }]);
          expect(
            yield* rows(
              "SELECT toUInt32(count()) AS n FROM clickbox.migrations WHERE database_name=currentDatabase() AND phase='failed' AND duration_ms IS NOT NULL AND query_id=attempt AND checksum_version=1",
            ),
          ).toEqual([{ n: 4 }]);
        }),
    );
  // External targets only promise database administration, not user management.
  if (!process.env.CLICKBOX_E2E_URL)
    it.effect("analyzes with a SELECT-only account", () =>
      Effect.gen(function* () {
        const { url, db } = yield* database;
        yield* apply(migrations).pipe(Effect.provide(db));
        const restricted = new URL(url);
        restricted.username = "cb_reader";
        yield* run(check, restricted.href);
        yield* run(
          [
            "node",
            "--import",
            "@clickbox/mapper/register",
            "rejected-write.ts",
          ],
          restricted.href,
        );
        const reader = yield* connect(restricted.href);
        yield* run(
          ["node", "../packages/cli/dist/index.js", "check", "--live"],
          restricted.href,
        );
        const denied = yield* Effect.flip(
          Effect.gen(function* () {
            const api = yield* ClickHouse;
            return yield* api.query(
              query("SELECT path FROM _clickbox_migrations_missing", {}),
              {},
            );
          }).pipe(Effect.provide(ClickHouse.layer(reader))),
        );
        expect(denied._tag).toBe("DatabaseRejected");
        const privileges = yield* Effect.tryPromise(async () => {
          const result = await reader.exec({
            query: "CHECK GRANT INSERT ON events",
          });
          return (await result.stream.toArray()).join("").trim();
        });
        expect(privileges).toBe("0");
      }),
    );
  it.effect("serializes concurrent applies with only a seed pending", () =>
    Effect.gen(function* () {
      const { db } = yield* database;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const seed = "20261218090100_seed_events";
      yield* fs.copy(join(migrations, seed), join(dir, seed));
      yield* Effect.gen(function* () {
        const target = yield* Database;
        yield* target.command(
          "CREATE TABLE events (id UInt64, workspace_id UInt64, name String) ENGINE=Memory",
        );
        const applied = yield* Effect.all([apply(dir), apply(dir)], {
          concurrency: 2,
        });
        expect(applied.map((a) => a.length).sort()).toEqual([0, 1]);
        expect(
          yield* target.rows("SELECT toUInt32(count()) AS n FROM events"),
        ).toEqual([{ n: 6 }]);
        expect(yield* inspect(dir)).toEqual([]);
      }).pipe(Effect.provide(db));
    }),
  );
  it.effect(
    "validates the last file before creating a journal or executing the first",
    () =>
      Effect.gen(function* () {
        const { db } = yield* database;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const root = join(dir, "migrations");
        yield* fs.copy(migrations, root);
        yield* Effect.gen(function* () {
          const target = yield* Database;
          for (const sql of [
            "INSERT INTO",
            "CREATE TABLE",
            "INSERT INTO other.events VALUES (1)",
          ]) {
            yield* fs.writeFileString(
              join(root, "20261218090100_seed_events/001_insert.sql"),
              sql,
            );
            expect((yield* Effect.flip(apply(root)))._tag).toBe(
              "InvalidMigration",
            );
            expect(yield* target.rows("SHOW TABLES")).toEqual([]);
          }
        }).pipe(Effect.provide(db));
      }),
  );
  it.effect(
    "keeps projected names across values and exposes deployment drift",
    () =>
      Effect.gen(function* () {
        const { client, db } = yield* database;
        yield* Effect.gen(function* () {
          const target = yield* Database;
          yield* target.command(
            "CREATE TABLE sample (id UInt32) ENGINE=Memory",
          );
          yield* target.command("INSERT INTO sample VALUES (7)");
          const sql =
            "SELECT id, {label:String} AS label, {p:UInt64} AS value FROM sample";
          const meta = yield* analyze(sql).pipe(
            Effect.provideService(AnalysisEngine, target),
          );
          expect(meta.row).toEqual({
            id: "UInt32",
            label: "String",
            value: "UInt64",
          });
          const q = query(sql, meta.params);
          for (const label of ["", "a\\b'\n", "🪿"]) {
            const p = label ? 2n ** 64n - 1n : 0n;
            expect(
              yield* Effect.tryPromise(() => q.run(client, { label, p })),
            ).toEqual([{ id: 7, label, value: p }]);
          }
          yield* target.command("DROP TABLE sample");
          yield* target.command(
            "CREATE TABLE sample (id UInt64) ENGINE=Memory",
          );
          yield* target.command("INSERT INTO sample VALUES (7)");
          expect(
            yield* Effect.tryPromise(() => q.run(client, { label: "", p: 0n })),
          ).toEqual([{ id: 7n, label: "", value: 0n }]);
        }).pipe(Effect.provide(db));
      }),
  );
  it.effect(
    "interrupts a running server query, ends a stream early and reuses the client",
    () =>
      Effect.gen(function* () {
        const { client, url } = yield* database;
        const observer = yield* connect(url);
        const marker = "cb_cancel_" + crypto.randomUUID().replaceAll("-", "");
        const slow = query(
          "SELECT sleepEachRow(0.1) AS delay FROM numbers(50) SETTINGS max_block_size=1 /* " +
            marker +
            " */",
          {},
        );
        yield* Effect.gen(function* () {
          const api = yield* ClickHouse;
          const fiber = yield* api.query(slow, {}).pipe(Effect.forkChild);
          const active = Effect.tryPromise(async () => {
            const response = await observer.query({
              query:
                "SELECT query_id FROM system.processes WHERE query LIKE {pattern:String} AND query_id != currentQueryID()",
              query_params: { pattern: "%" + marker + "%" },
              format: "JSONEachRow",
            });
            return (await response.json()).length > 0;
          });
          yield* active.pipe(
            Effect.repeat({
              until: Boolean,
              schedule: Schedule.spaced("30 millis"),
            }),
            Effect.timeout("3 seconds"),
          );
          yield* Fiber.interrupt(fiber).pipe(Effect.timeout("2 seconds"));
          const many = query("SELECT number FROM numbers(1000000)", {});
          expect(
            yield* Stream.runCollect(Stream.take(api.stream(many, {}), 1)),
          ).toEqual([{ number: 0n }]);
        }).pipe(Effect.provide(ClickHouse.layer(client)));
        expect(
          yield* Effect.tryPromise(() =>
            query("SELECT toUInt32(1) AS n", {}).run(client, {}),
          ),
        ).toEqual([{ n: 1 }]);
      }),
  );
  it.effect(
    "blocks replay when the HTTP acknowledgement is lost after a committed INSERT",
    () =>
      Effect.gen(function* () {
        const { url, db } = yield* database;
        const target = new URL(url);
        const proxy = createServer((incoming, outgoing) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk) => chunks.push(chunk));
          incoming.on("end", () => {
            const body = Buffer.concat(chunks);
            const send =
              target.protocol === "https:" ? httpsRequest : httpRequest;
            const upstream = send(
              {
                hostname: target.hostname,
                port: target.port,
                method: incoming.method,
                path: incoming.url,
                headers: { ...incoming.headers, host: target.host },
              },
              (response) => {
                if (
                  response.statusCode === 200 &&
                  body.toString().includes("INSERT INTO events")
                ) {
                  response.resume();
                  response.on("end", () => outgoing.destroy());
                } else {
                  outgoing.writeHead(
                    response.statusCode ?? 500,
                    response.headers,
                  );
                  response.pipe(outgoing);
                }
              },
            );
            upstream.on("error", () => outgoing.destroy());
            upstream.end(body);
          });
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            proxy.closeAllConnections();
            proxy.close();
          }),
        );
        proxy.listen(0, "127.0.0.1");
        yield* Effect.promise(() => once(proxy, "listening"));
        const address = proxy.address();
        if (!address || typeof address === "string")
          throw Error("No proxy port");
        const local = new URL(url);
        local.protocol = "http:";
        local.host = "127.0.0.1:" + address.port;
        const client = yield* connect(local.href);
        const error = yield* Effect.flip(
          apply(migrations).pipe(Effect.provide(Database.borrow(client))),
        );
        expect(error._tag).toBe("ExecutionUncertain");
        yield* Effect.gen(function* () {
          const live = yield* Database;
          expect((yield* Effect.flip(apply(migrations)))._tag).toBe(
            "UnresolvedAttempt",
          );
          expect(
            yield* live.rows("SELECT toUInt32(count()) AS n FROM events"),
          ).toEqual([{ n: 6 }]);
        }).pipe(Effect.provide(db));
      }),
  );
  it.effect(
    "verifies isolated packed consumers and production deployment",
    () =>
      Effect.gen(function* () {
        const { url, db } = yield* database;
        yield* apply(migrations).pipe(Effect.provide(db));
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped();
        const result = yield* run(["node", "installed.ts", temp], url);
        console.log(result?.stdout);
      }),
    180000,
  );

  it.effect(
    "runs the bundled Promise and preload consumers after CLI migrations",
    () =>
      Effect.gen(function* () {
        const bundle = yield* build;
        yield* run(check);
        const { url } = yield* database;
        yield* run(
          [
            "node",
            "../packages/cli/dist/index.js",
            "migrate",
            "apply",
            "migrations",
          ],
          url,
        );
        yield* run(["node", bundle], url);
        yield* run(
          [
            "node",
            "--import",
            "./without-effect.ts",
            "--import",
            "@clickbox/mapper/register",
            "promise.ts",
          ],
          url,
        );

        yield* run(["nub", "consumer.ts"], url);
        yield* run(
          ["node", "--import", "@clickbox/mapper/register", "consumer.ts"],
          url,
        );
      }),
  );

  it.effect("refuses to repeat a seed when its success record is lost", () =>
    Effect.gen(function* () {
      const { db } = yield* database;
      yield* Effect.gen(function* () {
        yield* verifyReplay;
        const target = yield* Database;
        yield* target.command(
          "ALTER TABLE _clickbox_migrations DELETE WHERE phase = 'succeeded' AND path LIKE '%seed_events%' SETTINGS mutations_sync=1",
        );
        const failure = yield* Effect.flip(apply(migrations));
        expect(failure._tag).toBe("UnresolvedAttempt");
        expect(
          yield* target.rows("SELECT toUInt32(count()) AS total FROM events"),
        ).toEqual([{ total: 6 }]);
      }).pipe(Effect.provide(db));
    }),
  );

  it.effect(
    "rejects DEFAULT in the migrator even though the server accepts it",
    () =>
      Effect.gen(function* () {
        const { db } = yield* database;
        const rejection = yield* Effect.flip(
          apply(liveOnly).pipe(Effect.provide(db)),
        );
        const [step] = yield* load(liveOnly);
        expect(rejection).toMatchObject({
          _tag: "InvalidMigration",
          path: step!.path,
        });
        const target = Context.get(yield* Layer.build(db), Database);
        yield* target.command(step!.sql);
        expect(
          yield* target.rows(
            "SELECT default_kind FROM system.columns WHERE database=currentDatabase() AND table='defaults' AND name='id'",
          ),
        ).toEqual([{ default_kind: "DEFAULT" }]);
      }),
  );

  it.effect(
    "matches embedded inference to live metadata and detects server drift",
    () =>
      Effect.gen(function* () {
        const { url, db } = yield* database;
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* fs.readFileString(
          join(root, "queries/get_events.sql"),
        );
        const embedded = yield* Layer.build(
          localAnalysis(yield* load(migrations)),
        );
        const live = yield* Layer.build(db);
        const target = Context.get(live, Database);
        const version = "SELECT version() AS version";
        const info = JSON.stringify({
          profile: "UTC",
          embedded: yield* Context.get(embedded, AnalysisEngine).rows(
            version,
            {},
          ),
          server: yield* target.rows(version),
        });
        const compile = (diagnostic?: RegExp) =>
          run(check, url, diagnostic).pipe(
            Effect.mapError(
              (cause) =>
                new Error(info + " live compiler check failed", { cause }),
            ),
          );
        yield* compile(/get_events\.sql.*clickbox1.*UNKNOWN_TABLE/);
        yield* apply(migrations).pipe(Effect.provide(db));
        yield* compile();
        yield* checkRejections(url).pipe(
          Effect.mapError(
            (cause) =>
              new Error(info + " SQL rejection check failed", { cause }),
          ),
        );
        yield* verifyAnalysis("embedded", info).pipe(
          Effect.provideContext(embedded),
        );
        yield* verifyAnalysis("server", info).pipe(
          Effect.provideService(AnalysisEngine, target),
        );
        yield* run(
          [
            "node",
            "--import",
            "@clickbox/mapper/register",
            "compatibility-runtime.ts",
            info,
          ],
          url,
        );
        yield* target.command(
          "ALTER TABLE boundaries MODIFY COLUMN bucket UInt64",
        );
        yield* compile(/contracts\.ts.*TS2344/);
        yield* run(
          [
            "node",
            "--import",
            "@clickbox/mapper/register",
            "compatibility-drift.ts",
            info,
          ],
          url,
        );
        yield* target.command("ALTER TABLE events RENAME COLUMN name TO label");
        yield* compile(/get_events\.sql.*clickbox1.*UNKNOWN_IDENTIFIER/);
        yield* analyze(sql).pipe(Effect.provideContext(embedded));
      }),
  );
});
