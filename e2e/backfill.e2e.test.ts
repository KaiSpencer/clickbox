import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { serverTests, fixtureWith } from "./server.ts";

serverTests("Backfills", (it) => {
  // Concurrent suites append to the shared journal. These tests need stable
  // visibility and one deliberately mutates its own acknowledgement.
  const fixture = fixtureWith({ privateJournal: true });
  const backfillFixture = Effect.gen(function* () {
    const f = yield* fixture;
    const { command, file, addMigration, fs, dir } = f;
    yield* command("INSERT INTO events VALUES (1),(2),(3)");
    const copies = "CREATE TABLE copies (id UInt32) ENGINE=Memory";
    yield* file("schema/copies.sql", copies);
    const requires = yield* addMigration("copies", copies);
    yield* fs.makeDirectory(join(dir, "backfills", "copy"), {
      recursive: true,
    });
    const spec = {
      source: "events",
      destination: "copies",
      from: 1,
      to: 4,
      batchSize: 2,
      requires,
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
    "invalidates verified copy prerequisites when a referenced default changes",
    () =>
      Effect.gen(function* () {
        const { exec, fs, file, addMigration } = yield* backfillFixture;
        yield* addMigration(
          "default_value",
          "ALTER TABLE events ADD COLUMN n UInt32 DEFAULT 1",
        );
        yield* file(
          "backfills/copy/backfill.sql",
          "INSERT INTO copies SELECT n FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
        );

        yield* exec(["migrate", "apply"]);
        yield* exec(["backfill", "run", "copy", "--ingestion-paused"]);
        yield* addMigration(
          "changed_default",
          "ALTER TABLE events MODIFY COLUMN n UInt32 DEFAULT 2",
        );
        const finish = yield* exec(["migrate", "create", "finish"]);
        yield* fs.writeFileString(
          finish.path,
          "CREATE TABLE finished (id UInt32) ENGINE=Memory",
        );
        yield* fs.writeFileString(
          finish.path.replace("migration.sql", "requires.json"),
          JSON.stringify({ backfill: "copy" }),
        );
        expect((yield* exec(["migrate", "plan"])).blocker.reason).toContain(
          "Reverify",
        );
      }),
  );
  it.effect(
    "one resume clears overlapping pause requests without masking the next pause",
    () =>
      Effect.gen(function* () {
        const { exec, command, backfills } = yield* backfillFixture;
        yield* exec(["migrate", "apply"]);
        yield* exec(["backfill", "pause", "copy"]);
        // Reproduce two callers that both read the journal before either appended.
        yield* command(
          "INSERT INTO " +
            backfills +
            " (project, database_name, path, digest, attempt, phase) " +
            "SELECT project, database_name, path, digest, toString(generateUUIDv4()), phase " +
            "FROM " +
            backfills +
            " WHERE database_name=currentDatabase() AND path='copy.pause'",
        );
        yield* exec([
          "backfill",
          "resume",
          "copy",
          "--ingestion-paused",
          "--batches",
          "1",
        ]);
        const status = yield* exec(["backfill", "status", "copy"]);
        expect(status.completed).toBe(1);
        expect(status.pauseRequested).toBeUndefined();
        yield* exec(["backfill", "pause", "copy"]);
        yield* exec(
          ["backfill", "run", "copy", "--ingestion-paused"],
          /Pause requested/,
        );
      }),
  );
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
        const { exec, command, rows, backfills } = yield* backfillFixture;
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
          "SELECT toString(attempt) AS id FROM " +
            backfills +
            " WHERE database_name=currentDatabase() LIMIT 1",
        )) as { id: string }[];
        yield* command(
          "ALTER TABLE " +
            backfills +
            " DELETE WHERE attempt='" +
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
});
