import { Effect } from "effect";
import { expect } from "@effect/vitest";
import {
  batch,
  done,
  project,
  range,
  uncertain,
  verified,
  type Spec,
} from "./backfill-jobs.ts";
import { proxy } from "./proxy.ts";
import { database, serverTests } from "./server.ts";

// What a job covers, which tables and database it belongs to and what blocks
// it. Commands run in this worker. backfill-faults covers real processes.
serverTests("Backfill state", (it) => {
  it.effect(
    "computes exact batch bounds for partial, single, empty and near-2^53 ranges",
    () =>
      Effect.gen(function* () {
        const p = yield* project({ shared: true, apply: false });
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
        const p = yield* project({ shared: true });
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

        const q = yield* project({ shared: true });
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
        const r = yield* project({ shared: true });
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
        const p = yield* project({ shared: true });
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
        const p = yield* project({ shared: true });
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

  it.effect("blocks a job when a DEFAULT it reads through changes", () =>
    Effect.gen(function* () {
      const p = yield* project({ shared: true, apply: false });
      yield* p.addMigration(
        "sums",
        "CREATE TABLE raw (id UInt32, a UInt8 DEFAULT 1, b UInt8 DEFAULT a + 1) ENGINE=MergeTree ORDER BY id;\nCREATE TABLE sums (id UInt32, b UInt8) ENGINE=MergeTree ORDER BY id",
      );
      yield* p.exec(["migrate", "apply"]);
      yield* p.command(
        "INSERT INTO raw (id) SELECT number + 1 FROM numbers(10)",
      );
      yield* p.writeJob(
        "sums",
        { ...p.spec, source: "raw", destination: "sums" },
        "INSERT INTO sums SELECT id, b FROM raw WHERE id >= {from:UInt64} AND id < {to:UInt64}",
      );
      expect(
        (yield* p.run("sums", undefined, "--batches", "1")).json,
      ).toMatchObject({ completed: 1, state: "paused" });
      // The job never names a, but older rows can compute b from it.
      yield* p.command("ALTER TABLE raw MODIFY COLUMN a UInt8 DEFAULT 5");
      expect((yield* p.status("sums")).json).toMatchObject({
        completed: 1,
        state: "blocked",
      });
      yield* p.command("ALTER TABLE raw MODIFY COLUMN a UInt8 DEFAULT 1");
      expect((yield* p.run("sums")).json).toMatchObject({
        completed: 4,
        state: "verified",
      });
    }),
  );

  it.effect("refuses a job until its required migration is applied", () =>
    Effect.gen(function* () {
      const p = yield* project({ shared: true, apply: false });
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
