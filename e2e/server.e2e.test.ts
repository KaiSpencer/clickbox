import { query } from "clickbox";
import { ClickHouse } from "clickbox/effect";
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
import { expect } from "@effect/vitest";
import { Database, AnalysisEngine } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { apply, inspect } from "@clickbox/migrations";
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
import { database, connect, serverTests, fixture } from "./server.ts";

serverTests("ClickHouse Server", (it) => {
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
            "CREATE TABLE logs (id UInt32) ENGINE=MergeTree PARTITION BY intDiv(id, 10) ORDER BY id",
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
          // A server reused across releases can hold a journal created
          // before durations were recorded. Clickbox keeps writing to it.
          const timed = (yield* rows(
            "SELECT 1 FROM system.columns WHERE database='clickbox' AND table='migrations' AND name='duration_ms'",
          )).length;
          expect(
            yield* rows(
              "SELECT toUInt32(count()) AS n FROM clickbox.migrations WHERE database_name=currentDatabase() AND phase='failed'" +
                (timed
                  ? " AND duration_ms IS NOT NULL AND query_id=attempt AND checksum_version=1"
                  : ""),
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
          ["node", "--import", "clickbox-cli/register", "rejected-write.ts"],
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
            "clickbox-cli/register",
            "promise.ts",
          ],
          url,
        );

        yield* run(["nub", "consumer.ts"], url);
        yield* run(
          ["node", "--import", "clickbox-cli/register", "consumer.ts"],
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
    "rejects volatile DEFAULT in the migrator even though the server accepts it",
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
            "clickbox-cli/register",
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
            "clickbox-cli/register",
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
