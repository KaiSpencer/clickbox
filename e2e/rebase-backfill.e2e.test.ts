import { join } from "node:path";
import { Effect, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { clickbox, clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { emptyProject, serverTests } from "./server.ts";

const bounds = "id >= {from:UInt64} AND id < {to:UInt64}";
const events = (columns = "", comment = "") =>
  `CREATE TABLE events (id UInt32${columns}) ENGINE = MergeTree ORDER BY id${comment}`;

const rebase = Effect.fn(function* (
  p: Effect.Success<typeof emptyProject>,
  name: string,
) {
  // The new name has the current second, after the last migration.
  const last = (yield* p.fs.readDirectory(p.migrations))
    .filter((n) => /^\d/.test(n))
    .sort()
    .at(-1)!
    .slice(0, 14);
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
});

// Tables with rows, a job that copies them, and a migration that waits for it.
const project = Effect.gen(function* () {
  const p = yield* emptyProject;
  yield* p.file("schema/events.sql", events());
  const copies = (comment = "", columns = "") =>
    p.file(
      "schema/copies.sql",
      `CREATE TABLE copies (id UInt32${columns}) ENGINE = MergeTree ORDER BY id${comment}`,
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
  // The first migration, plus some seconds.
  const stamp = (seconds: number) =>
    String(BigInt(initial!.slice(0, 14)) + BigInt(seconds));
  const later = Effect.fn(function* (name: string, seconds: number) {
    const moved = stamp(seconds) + name.slice(14);
    yield* p.fs.rename(join(p.migrations, name), join(p.migrations, moved));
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
    later,
    // A rebase that is refused changes nothing. Then follow the steps in
    // docs/recovery.md, which place it after the first migration.
    place: Effect.fn(function* (name: string, first: string) {
      const before = yield* migrations;
      yield* p.exec(
        ["migrate", "rebase", name],
        new RegExp(
          `${first} is not fully applied yet.* Nothing was changed. Finish every backfill that has started`,
        ),
      );
      expect(yield* migrations).toEqual(before);
      return yield* later(name, 1);
    }),
    run: p.exec(["backfill", "run", "copy", "--ingestion-paused"]),
    resume: p.exec(["backfill", "resume", "copy", "--ingestion-paused"]),
    copied: Effect.gen(function* () {
      expect(yield* p.rows("SELECT id FROM copies ORDER BY id")).toEqual([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ]);
    }),
    waiting: Effect.gen(function* () {
      const name = yield* p.addMigration(
        "waited",
        "ALTER TABLE copies MODIFY COMMENT 'filled'",
      );
      yield* wait(name);
      yield* copies(" COMMENT 'filled'");
      return name;
    }),
    rebase: (name: string) => rebase(p, name),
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

  it.effect("keeps the order while other migrations are pending", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const waited = yield* p.later(yield* p.waiting, 5);
      yield* p.exec(["migrate", "rebase", waited], /already in order/);
      const late = yield* p.early(
        "late",
        "ALTER TABLE events MODIFY COMMENT 'late'",
      );
      yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
      const placed = yield* p.place(late, waited);
      yield* p.exec(
        ["migrate", "rebase", placed],
        /already in order\. Nothing was changed\. Finish every backfill/,
      );

      // The job works again, even after a lost reply.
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
      expect(yield* p.exec(["backfill", "status", "copy"])).toMatchObject({
        state: "blocked",
      });
      yield* p.command("SYSTEM FLUSH LOGS query_log");
      yield* p.exec(["backfill", "resolve", "copy"]);
      yield* p.resume;
      // The placed migration changes a table of the job.
      yield* p.exec(["migrate", "apply"], /backfill reverify copy/);
      yield* p.exec(["backfill", "reverify", "copy", "--ingestion-paused"]);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  it.effect("keeps a migration that is half applied in its place", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const half = yield* p.later(
        yield* p.addMigration(
          "half",
          "ALTER TABLE copies ADD COLUMN extra UInt8;\nALTER TABLE copies MODIFY COMMENT 'filled'",
        ),
        2,
      );
      yield* p.copies(" COMMENT 'filled'", ", extra UInt8");
      const deaf = yield* proxy(p.url, {
        rules: [
          { match: /ADD COLUMN extra/, fault: "loseResponse", once: true },
        ],
      });
      yield* Effect.flip(
        clickboxJson(
          ["migrate", "apply", p.migrations],
          deaf.url,
          undefined,
          p.cwd,
        ),
      );
      const lost = deaf.sent(/ADD COLUMN extra/).at(-1)!;
      yield* p.exec(["migrate", "resolve", lost.queryId!]);
      expect((yield* p.exec(["migrate", "status"])).pending).toBe(1);

      const late = yield* p.early(
        "late",
        "ALTER TABLE events MODIFY COMMENT 'late'",
      );
      yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
      yield* p.exec(
        ["migrate", "rebase", late],
        new RegExp(`${half} is not fully applied yet`),
      );
      yield* p.later(
        yield* p.addMigration(
          "next",
          "ALTER TABLE events ADD COLUMN extra UInt8",
        ),
        6,
      );
      yield* p.file(
        "schema/events.sql",
        events(", extra UInt8", " COMMENT 'late'"),
      );
      yield* p.exec(
        ["migrate", "rebase", late],
        new RegExp(`${half} is not fully applied yet`),
      );
      yield* p.later(late, 4);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
    }),
  );

  it.effect("keeps a started job usable before a pending schema change", () =>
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
      const wider = yield* p.later(
        yield* p.addMigration(
          "wider",
          "ALTER TABLE copies ADD COLUMN extra UInt8",
        ),
        5,
      );
      yield* p.later(yield* p.waiting, 6);
      yield* p.copies(" COMMENT 'filled'", ", extra UInt8");
      const late = yield* p.early(
        "late",
        "ALTER TABLE events MODIFY COMMENT 'late'",
      );
      yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
      yield* p.place(late, wider);
      yield* p.resume;
      yield* p.exec(["migrate", "apply"], /backfill reverify copy/);
      yield* p.exec(["backfill", "reverify", "copy", "--ingestion-paused"]);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  it.effect("keeps a waiting migration before one that breaks its job", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.run;
      yield* p.later(
        yield* p.addMigration("renamed", "RENAME TABLE events TO archive"),
        5,
      );
      yield* p.file("schema/events.sql", events().replace("events", "archive"));
      const late = yield* p.early(
        "late",
        "ALTER TABLE copies MODIFY COMMENT 'filled'",
      );
      yield* p.wait(late);
      yield* p.copies(" COMMENT 'filled'");
      yield* p.exec(
        ["migrate", "rebase", late],
        /It waits for backfill copy\..* Nothing was changed\. Finish every backfill/,
      );
      yield* p.later(late, 1);
      const plan = yield* p.exec(["migrate", "plan"]);
      yield* p.exec([
        "migrate",
        "apply",
        ...(plan.confirmation ? ["--confirm", plan.confirmation] : []),
      ]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  it.effect("keeps a migration before every job that requires it", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const late = yield* p.early(
        "late",
        "ALTER TABLE copies ADD COLUMN extra UInt8",
      );
      yield* p.fs.copy(
        join(p.dir, "backfills/copy"),
        join(p.dir, "backfills/again"),
      );
      const spec = join(p.dir, "backfills/copy/backfill.json");
      const other = join(p.dir, "backfills/again/backfill.json");
      yield* p.job(late);
      yield* p.fs.copyFile(spec, other);
      const waited = yield* p.later(yield* p.waiting, 5);
      yield* p.copies(" COMMENT 'filled'", ", extra UInt8");
      const placed = yield* p.place(late, waited);
      yield* p.job(placed);
      yield* p.fs.copyFile(spec, other);
      yield* p.exec(["migrate", "apply"], /Waiting for verified backfill/);
      yield* p.run;
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  // A migration that is applied while the late one is still on its branch.
  const publish = Effect.fn(function* (
    p: Effect.Success<typeof project>,
    name: string,
    sql: string,
  ) {
    const added = yield* p.later(yield* p.addMigration(name, sql), 3);
    const plan = yield* p.exec(["migrate", "plan"]);
    yield* p.exec([
      "migrate",
      "apply",
      ...(plan.confirmation ? ["--confirm", plan.confirmation] : []),
    ]);
    return added;
  });
  const refuse = Effect.fn(function* (
    p: Effect.Success<typeof project>,
    name: string,
    last: string,
  ) {
    yield* p.exec(
      ["migrate", "rebase", name],
      new RegExp(
        `It waits for backfill copy\\. .* could run that backfill after ${last}, .* Nothing was changed\\. Finish every backfill that has started before you apply anything\\. See https://clickbox.dev/docs/recovery#move-a-migration-that-waits-for-a-backfill`,
      ),
    );
    expect(yield* p.fs.exists(join(p.migrations, name))).toBe(true);
  });
  const other = "CREATE TABLE other (id UInt32) ENGINE = MergeTree ORDER BY id";

  for (const [state, batches] of [
    ["has not started", 0],
    ["has not finished", 1],
    ["is verified", 2],
  ] as const)
    it.effect(`refuses to move a migration whose backfill ${state}`, () =>
      Effect.gen(function* () {
        const p = yield* project;
        if (batches)
          yield* p.exec([
            "backfill",
            "run",
            "copy",
            "--ingestion-paused",
            "--batches",
            String(batches),
          ]);
        const last = yield* publish(p, "published", other);
        yield* p.file("schema/other.sql", other);
        const late = yield* p.later(yield* p.waiting, 1);
        yield* refuse(p, late, last);
        // The steps in docs/recovery.md.
        yield* p.later(late, 4);
        if (batches < 2) {
          yield* p.exec(["migrate", "apply"], /Waiting for verified backfill/);
          yield* batches ? p.resume : p.run;
        }
        yield* p.exec(["migrate", "apply"]);
        yield* p.clean;
        yield* p.copied;
      }),
    );

  it.effect("moves a migration by hand after its job lost its table", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const renamed = yield* publish(
        p,
        "renamed",
        "RENAME TABLE events TO archive",
      );
      yield* p.file("schema/events.sql", events().replace("events", "archive"));
      const late = yield* p.later(yield* p.waiting, 1);
      // The job comes first, even if another migration is pending too.
      yield* p.later(yield* p.addMigration("next", other), 6);
      yield* p.file("schema/other.sql", other);
      yield* refuse(p, late, renamed);
      // The job has not started, so it can use the new name.
      for (const file of ["backfill.json", "backfill.sql", "verify.sql"]) {
        const path = join(p.dir, "backfills/copy", file);
        const text = yield* p.fs.readFileString(path);
        yield* p.fs.writeFileString(path, text.replaceAll("events", "archive"));
      }
      yield* p.later(late, 4);
      yield* p.exec(["migrate", "apply"], /Waiting for verified backfill/);
      yield* p.run;
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  it.effect("moves a migration by hand when its job needs verification", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.run;
      const wider = yield* publish(
        p,
        "wider",
        "ALTER TABLE copies ADD COLUMN extra UInt8",
      );
      const late = yield* p.later(yield* p.waiting, 1);
      yield* p.copies(" COMMENT 'filled'", ", extra UInt8");
      yield* refuse(p, late, wider);
      yield* p.later(late, 4);
      yield* p.exec(["migrate", "apply"], /backfill reverify copy/);
      yield* p.exec(["backfill", "reverify", "copy", "--ingestion-paused"]);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  it.effect("refuses an order that a new database could never run", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const waited = yield* p.waiting;
      yield* p.run;
      const plan = yield* p.exec(["migrate", "plan"]);
      yield* p.exec(["migrate", "apply"]);
      const late = yield* p.early(
        "late",
        "ALTER TABLE events MODIFY COMMENT 'late'",
      );
      yield* p.file("schema/events.sql", events("", " COMMENT 'late'"));
      yield* p.job(late);
      const refused = p.exec(
        ["migrate", "rebase", late],
        new RegExp(
          `${waited} waited for backfill copy, which now requires this migration.* Nothing was changed`,
        ),
      );
      yield* refused;
      // A file system that ignores case finds the job under this name too.
      const copy = join(p.dir, "backfills/copy");
      if (yield* p.fs.exists(join(p.dir, "backfills/COPY"))) {
        yield* p.fs.rename(copy, join(p.dir, "backfills/Copy"));
        yield* refused;
        yield* p.fs.rename(join(p.dir, "backfills/Copy"), copy);
      }
      yield* p.job();
      // A token from migrate plan never approves a rebase.
      expect(plan.token).toMatch(/^[0-9a-f]{20}$/);
      yield* p.exec(
        ["migrate", "rebase", late, "--confirm", plan.token],
        /Stale approval/,
      );
      yield* p.rebase(late);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
    }),
  );

  it.effect("names the backfill of a migration that writes rows", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.run;
      yield* publish(p, "published", other);
      yield* p.file("schema/other.sql", other);
      const late = yield* p.later(
        yield* p.addMigration("late", "INSERT INTO events VALUES (9)"),
        1,
      );
      yield* p.exec(["migrate", "rebase", late], /Data writes cannot/);
      yield* p.wait(late);
      yield* p.exec(
        ["migrate", "rebase", late],
        /It writes rows, which rebase never reorders, and waits for backfill copy\..* Nothing was changed\..*#move-a-migration-that-waits-for-a-backfill/,
      );
    }),
  );

  it.effect("lists started backfills until they are verified", () =>
    Effect.gen(function* () {
      const p = yield* project;
      const late = yield* p.early(
        "late",
        "ALTER TABLE copies MODIFY COMMENT 'filled'",
      );
      const aside = join(p.dir, late);
      const moveAside = p.fs.rename(join(p.migrations, late), aside);
      const moveBack = p.fs.rename(aside, join(p.migrations, late));
      const preview = Effect.gen(function* () {
        yield* p.copies(" COMMENT 'filled'");
        const { stdout } = yield* clickbox(
          ["migrate", "rebase", late, p.migrations],
          p.url,
          p.cwd,
        );
        return {
          text: stdout,
          data: yield* p.exec(["migrate", "rebase", late]),
        };
      });
      expect((yield* preview).data).not.toHaveProperty("unfinished");

      yield* moveAside;
      yield* p.copies();
      yield* p.exec([
        "backfill",
        "run",
        "copy",
        "--ingestion-paused",
        "--batches",
        "1",
      ]);
      yield* moveBack;
      const started = yield* preview;
      expect(started.data.unfinished).toEqual(["copy"]);
      expect(started.text).toContain(
        "Finish backfill copy before you apply this migration.",
      );
      // A history that cannot be verified does not stop a rebase.
      yield* p.command(`RENAME TABLE ${p.backfills} TO ${p.backfills}_kept`);
      yield* p.command(
        `CREATE VIEW ${p.backfills} AS SELECT * FROM ${p.backfills}_kept`,
      );
      const unknown = yield* preview;
      expect(unknown.data.unfinished).toBeNull();
      expect(unknown.data.confirmation).toBe(started.data.confirmation);
      expect(unknown.text).toContain("Could not read the backfill history.");
      yield* p.command(`DROP VIEW ${p.backfills}`);
      yield* p.command(`RENAME TABLE ${p.backfills}_kept TO ${p.backfills}`);

      yield* moveAside;
      yield* p.copies();
      yield* p.resume;
      yield* moveBack;
      expect((yield* preview).data).not.toHaveProperty("unfinished");
      yield* p.rebase(late);
      yield* p.exec(["migrate", "apply"]);
      yield* p.clean;
      yield* p.copied;
    }),
  );

  it.effect("reports jobs that name the migration", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* publish(p, "published", other);
      yield* p.file("schema/other.sql", other);
      const late = yield* p.later(
        yield* p.addMigration(
          "late",
          "ALTER TABLE copies MODIFY COMMENT 'filled'",
        ),
        1,
      );
      yield* p.copies(" COMMENT 'filled'");
      // A job that appears after the preview needs a new approval, and a draft
      // that cannot be read does not matter.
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
        new RegExp(`Apply prerequisite ${late} first`),
      );
      yield* p.job(name);
      expect((yield* p.run).state).toBe("verified");
    }),
  );
});
