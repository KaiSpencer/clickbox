import { join } from "node:path";
import { Effect, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { emptyProject, serverTests } from "./server.ts";

const bounds = "id >= {from:UInt64} AND id < {to:UInt64}";
const events = (columns = "", comment = "") =>
  `CREATE TABLE events (id UInt32${columns}) ENGINE = MergeTree ORDER BY id${comment}`;

// Tables with rows, a job that copies them, and a migration that waits for it.
const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  yield* p.file("schema/events.sql", events());
  const copies = (comment = "") =>
    p.file(
      "schema/copies.sql",
      `CREATE TABLE copies (id UInt32) ENGINE = MergeTree ORDER BY id${comment}`,
    );
  yield* copies();
  yield* p.exec(["migrate", "generate", "initial"]);
  yield* p.exec(["migrate", "apply"]);
  yield* p.command("INSERT INTO events VALUES (1), (2), (3)");
  const migrations = Effect.map(p.fs.readDirectory(p.migrations), (names) =>
    names.filter((name) => /^\d/.test(name)).sort(),
  );
  const [initial] = yield* migrations;
  yield* p.fs.makeDirectory(join(p.dir, "backfills/copy"), {
    recursive: true,
  });
  const job = (requires = initial) =>
    p.file(
      "backfills/copy/backfill.json",
      JSON.stringify({
        version: 2,
        source: "events",
        destination: "copies",
        requires,
        range: { column: "id", type: "UInt64", from: 0, to: 4 },
        strategy: "range",
        batchSize: 2,
      }),
    );
  yield* job();
  yield* p.file(
    "backfills/copy/backfill.sql",
    `INSERT INTO copies (id) SELECT id FROM events WHERE ${bounds}`,
  );
  yield* p.file(
    "backfills/copy/verify.sql",
    `SELECT (SELECT count() FROM copies WHERE ${bounds}) = (SELECT count() FROM events WHERE ${bounds}) AS ok`,
  );
  // A branch adds this before migrations that are already applied.
  const early = Effect.fn(function* (name: string, sql: string) {
    const added = yield* p.addMigration(name, sql);
    const moved = "20200101000000_" + name;
    yield* p.fs.rename(join(p.migrations, added), join(p.migrations, moved));
    return moved;
  });
  const wait = (name: string) =>
    p.file(`migrations/${name}/requires.json`, '{"backfill":"copy"}');
  return {
    ...p,
    copies,
    job,
    early,
    wait,
    run: p.exec(["backfill", "run", "copy", "--ingestion-paused"]),
    waiting: Effect.gen(function* () {
      const name = yield* p.addMigration(
        "waited",
        "ALTER TABLE copies MODIFY COMMENT 'filled'",
      );
      yield* wait(name);
      yield* copies(" COMMENT 'filled'");
      return name;
    }),
    rebase: Effect.fn(function* (name: string) {
      // The new name has the current second, after the last migration.
      const last = (yield* migrations).at(-1)!.slice(0, 14);
      yield* Effect.sync(() =>
        new Date().toISOString().replace(/\D/g, "").slice(0, 14),
      ).pipe(
        Effect.repeat({
          until: (now) => now > last,
          schedule: Schedule.spaced("50 millis"),
        }),
      );
      const preview = yield* p.exec(["migrate", "rebase", name]);
      const result = yield* p.exec([
        "migrate",
        "rebase",
        name,
        "--confirm",
        preview.confirmation,
      ]);
      return { preview, result, name: result.path.split("/").at(-1) as string };
    }),
    clean: Effect.gen(function* () {
      expect((yield* p.exec(["migrate", "status"])).pending).toBe(0);
      expect((yield* p.exec(["schema", "diff"])).changes).toEqual([]);
    }),
  };
});

serverTests("Rebase and backfills", (it) => {
  it.effect(
    "a migration that waited for a backfill does not block later rebases",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.waiting;
        yield* p.run;
        yield* p.exec(["migrate", "apply"]);
        // The job changed its table since, and its files are gone.
        yield* p.fs.remove(join(p.dir, "backfills"), { recursive: true });

        for (const column of ["a", "b"]) {
          const name = yield* p.early(
            column,
            `ALTER TABLE events ADD COLUMN ${column} UInt8`,
          );
          yield* p.file(
            "schema/events.sql",
            events(column === "a" ? ", a UInt8" : ", a UInt8, b UInt8"),
          );
          yield* p.exec(["migrate", "apply"], /History differs/);
          const { preview } = yield* p.rebase(name);
          expect(preview).not.toHaveProperty("waiting");
          yield* p.exec(["migrate", "apply"]);
          yield* p.clean;
        }
      }),
  );

  it.effect("refuses while an earlier migration waits for its backfill", () =>
    Effect.gen(function* () {
      const p = yield* project;
      // The branch arrives after another migration was applied, so its
      // position is wrong whatever the job does.
      yield* p.waiting;
      const late = yield* p.early(
        "late",
        "ALTER TABLE events MODIFY COMMENT 'late'",
      );
      yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
      const refused = (reason: RegExp) =>
        p.exec(["migrate", "rebase", late], reason);
      yield* refused(
        /waited is not applied yet.*Move 20200101000000_late out of.*backfill status copy/s,
      );

      // The way out that the message describes.
      const aside = join(p.dir, late);
      const inside = join(p.migrations, late);
      yield* p.fs.rename(inside, aside);
      const deaf = yield* proxy(p.url, {
        rules: [
          { match: /INSERT INTO copies\b/, fault: "loseResponse", once: true },
        ],
      });
      yield* clickboxJson(
        ["backfill", "run", "copy", "--ingestion-paused", p.migrations],
        deaf.url,
        /uncertain|unknown/i,
        p.cwd,
      );
      yield* p.fs.rename(aside, inside);
      yield* refused(/finish every backfill that has started/);

      yield* p.fs.rename(inside, aside);
      yield* p.command("SYSTEM FLUSH LOGS");
      yield* p.exec(["backfill", "resolve", "copy"]);
      yield* p.exec(["backfill", "resume", "copy", "--ingestion-paused"]);
      yield* p.fs.rename(aside, inside);
      // Verified, but the migration that waited for it has not run.
      yield* refused(/waited is not applied yet/);

      yield* p.fs.rename(inside, aside);
      yield* p.exec(["migrate", "apply"]);
      yield* p.fs.rename(aside, inside);
      yield* p.rebase(late);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      expect(yield* p.rows("SELECT id FROM copies ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ]);
    }),
  );

  it.effect("the way out also works if the job needs a pending migration", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const needed = yield* p.addMigration(
        "needed",
        "ALTER TABLE copies ADD COLUMN extra UInt8",
      );
      yield* p.job(needed);
      yield* p.waiting;
      yield* p.file(
        "schema/copies.sql",
        "CREATE TABLE copies (id UInt32, extra UInt8) ENGINE = MergeTree ORDER BY id COMMENT 'filled'",
      );
      const late = yield* p.early(
        "late",
        "ALTER TABLE events MODIFY COMMENT 'late'",
      );
      yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
      yield* p.exec(
        ["migrate", "rebase", late],
        /needed is not applied yet.*apply until nothing is pending, and run or reverify a backfill/s,
      );
      yield* p.fs.rename(join(p.migrations, late), join(p.dir, late));
      yield* p.exec(["migrate", "apply"], /Waiting for verified backfill/);
      yield* p.run;
      yield* p.exec(["migrate", "apply"]);
      yield* p.fs.rename(join(p.dir, late), join(p.migrations, late));
      yield* p.rebase(late);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
    }),
  );

  it.effect.each(["pending", "moved"] as const)(
    "a started job survives when the %s migration waits for it",
    (waits) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.exec([
          "backfill",
          "run",
          "copy",
          "--ingestion-paused",
          "--batches",
          "1",
        ]);
        yield* p.addMigration(
          "wider",
          "ALTER TABLE copies ADD COLUMN extra UInt8",
        );
        if (waits === "pending") yield* p.waiting;
        yield* p.file(
          "schema/copies.sql",
          "CREATE TABLE copies (id UInt32, extra UInt8) ENGINE = MergeTree ORDER BY id" +
            (waits === "pending" ? " COMMENT 'filled'" : ""),
        );
        const late = yield* p.early(
          "late",
          "ALTER TABLE events MODIFY COMMENT 'late'",
        );
        if (waits === "moved") yield* p.wait(late);
        yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
        yield* p.exec(
          ["migrate", "rebase", late],
          /finish every backfill that has started before you apply anything/,
        );
        yield* p.fs.rename(join(p.migrations, late), join(p.dir, late));
        yield* p.exec(["backfill", "resume", "copy", "--ingestion-paused"]);
        const back = Effect.gen(function* () {
          yield* p.fs.rename(join(p.dir, late), join(p.migrations, late));
          yield* p.rebase(late);
        });
        if (waits === "moved") {
          yield* p.exec(["migrate", "apply"]);
          yield* back;
        }
        yield* p.exec(["migrate", "apply"], /backfill reverify copy/);
        yield* p.exec(["backfill", "reverify", "copy", "--ingestion-paused"]);
        yield* p.exec(["migrate", "apply"]);
        if (waits === "pending") {
          yield* back;
          yield* p.exec(["migrate", "apply"]);
        }
        yield* p.clean;
        expect(yield* p.rows("SELECT id FROM copies ORDER BY id")).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
        ]);
      }),
  );

  it.effect("keeps a migration before the job that requires it", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const published = yield* p.addMigration(
        "published",
        "ALTER TABLE events MODIFY COMMENT 'published'",
      );
      yield* p.exec(["migrate", "apply"]);
      yield* p.file("schema/events.sql", events("", " COMMENT 'published'"));
      const late = yield* p.early(
        "late",
        "ALTER TABLE copies ADD COLUMN extra UInt8",
      );
      yield* p.job(late);
      const added = yield* p.waiting;
      const after = (seconds: bigint, name: string) =>
        String(BigInt(published.slice(0, 14)) + seconds) + name;
      const waited = after(9n, "_waited");
      yield* p.fs.rename(join(p.migrations, added), join(p.migrations, waited));
      yield* p.file(
        "schema/copies.sql",
        "CREATE TABLE copies (id UInt32, extra UInt8) ENGINE = MergeTree ORDER BY id COMMENT 'filled'",
      );
      yield* p.exec(
        ["migrate", "rebase", late],
        new RegExp(`after ${published} and before ${waited}\\.`),
      );
      const between = after(1n, "_late");
      yield* p.fs.rename(join(p.migrations, late), join(p.migrations, between));
      yield* p.job(between);
      yield* p.exec(["migrate", "plan"]);
      yield* p.exec(["migrate", "apply"], /Waiting for verified backfill/);
      yield* p.run;
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
    }),
  );

  it.effect("a rebased migration still waits for its own backfill", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const late = yield* p.early(
        "late",
        "ALTER TABLE copies MODIFY COMMENT 'filled'",
      );
      yield* p.wait(late);
      yield* p.copies(" COMMENT 'filled'");
      const { preview, name } = yield* p.rebase(late);
      expect(preview.waiting).toMatchObject({ job: "copy" });
      expect(
        yield* p.fs.readFileString(join(p.migrations, name, "requires.json")),
      ).toBe('{"backfill":"copy"}');
      yield* p.exec(["migrate", "apply"], /Waiting for verified backfill/);
      yield* p.run;
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
    }),
  );

  it.effect(
    "a rebased migration waits for verification after its job's table changed",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.run;
        yield* p.addMigration(
          "published",
          "ALTER TABLE copies ADD COLUMN extra UInt8",
        );
        yield* p.exec(["migrate", "apply"]);
        yield* p.file(
          "schema/copies.sql",
          "CREATE TABLE copies (id UInt32, extra UInt8) ENGINE = MergeTree ORDER BY id COMMENT 'filled'",
        );
        const late = yield* p.early(
          "late",
          "ALTER TABLE copies MODIFY COMMENT 'filled'",
        );
        yield* p.wait(late);
        const { preview } = yield* p.rebase(late);
        expect(preview.waiting.reason).toMatch(/backfill reverify copy/);
        yield* p.exec(["migrate", "apply"], /backfill reverify copy/);
        yield* p.exec(["backfill", "reverify", "copy", "--ingestion-paused"]);
        yield* p.exec(["migrate", "apply"]);
        yield* p.clean;
      }),
  );

  it.effect("reports jobs that name the migration, and refuses a cycle", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const late = yield* p.early(
        "late",
        "ALTER TABLE copies MODIFY COMMENT 'filled'",
      );
      yield* p.copies(" COMMENT 'filled'");
      yield* p.job(late);
      yield* p.wait(late);
      yield* p.exec(
        ["migrate", "rebase", late],
        /Missing or cyclic prerequisite/,
      );

      yield* p.fs.remove(join(p.migrations, late, "requires.json"));
      // A job that appears after the preview needs a new approval, and a draft
      // that cannot be read does not matter.
      yield* p.job();
      yield* p.fs.makeDirectory(join(p.dir, "backfills/draft"));
      yield* p.file("backfills/draft/backfill.json", "{");
      const stale = yield* p.exec(["migrate", "rebase", late]);
      expect(stale).not.toHaveProperty("jobs");
      yield* p.job(late);
      yield* p.exec(
        ["migrate", "rebase", late, "--confirm", stale.confirmation],
        /Stale approval/,
      );
      const { preview, result, name } = yield* p.rebase(late);
      expect(preview.jobs).toEqual(["copy"]);
      expect(result.jobs).toEqual(["copy"]);
      yield* p.exec(["migrate", "apply"]);
      // The old name fails safely until the job names the new one.
      yield* p.exec(
        ["backfill", "run", "copy", "--ingestion-paused"],
        /Apply prerequisite 20200101000000_late first/,
      );
      yield* p.job(name);
      expect((yield* p.run).state).toBe("verified");
    }),
  );
});
