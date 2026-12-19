import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { run } from "./fixtures.ts";
import { join } from "node:path";
import { database, serverTests, fixture } from "./server.ts";

serverTests("Materialized views", (it) => {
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
        yield* command("INSERT INTO events VALUES (4),(4)");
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
        yield* exec(["migrate", "apply", "--confirm", plan.confirmation]);
        yield* command("INSERT INTO events VALUES (5),(5)");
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
});
