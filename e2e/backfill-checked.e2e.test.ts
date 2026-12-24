import { Effect, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { run, cli } from "./fixtures.ts";
import { hold, start, STARTED } from "./hold.ts";
import { proxy } from "./proxy.ts";
import { database, emptyProject, fixture, serverTests } from "./server.ts";

const counts = `CREATE TABLE counts (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id;
CREATE MATERIALIZED VIEW counts_mv TO counts AS SELECT id, count() AS n FROM events GROUP BY id;`;
type Exec = (args: string[], failure?: RegExp) => Effect.Effect<any, unknown>;
// Changing a view needs approval.
const apply = Effect.fn(function* (exec: Exec, failure?: RegExp) {
  const { confirmation } = yield* exec(["migrate", "plan"]);
  return yield* exec(
    ["migrate", "apply", ...(confirmation ? ["--confirm", confirmation] : [])],
    failure,
  );
});
const query = (select: string) =>
  `ALTER TABLE counts_mv MODIFY QUERY SELECT id, ${select} AS n FROM events GROUP BY id`;

serverTests("Stored definitions of a backfill", (it) => {
  const project = Effect.gen(function* () {
    const f = yield* fixture;
    const { exec, command, addMigration, fs, dir } = f;
    yield* command("INSERT INTO events VALUES (1),(1),(2),(5)");
    yield* addMigration("counts", counts.replace(/;$/, ""));
    yield* exec(["migrate", "apply"]);
    const path = join(dir, "backfills/job/backfill.json");
    return {
      ...f,
      create: (format = "") =>
        exec(
          `backfill create job --view counts_mv --from 1 --to 9 --batch-size 4${format}`.split(
            " ",
          ),
        ),
      job: (action: string, failure?: RegExp, ...rest: string[]) =>
        exec(
          ["backfill", action, "job", "--ingestion-paused", ...rest],
          failure,
        ),
      migrate: Effect.fn(function* (name: string, sql: string) {
        const id = yield* addMigration(name, sql);
        yield* apply(exec);
        return id;
      }),
      edit: Effect.fn(function* (
        change: (spec: Record<string, unknown>) => object,
      ) {
        const spec = JSON.parse(yield* fs.readFileString(path));
        yield* fs.writeFileString(path, JSON.stringify(change(spec)));
      }),
      stored: f.rows("SELECT toUInt32(count()) AS n FROM counts"),
    };
  });
  const formats = [
    ["without a version", ""],
    ["version 2", " --strategy range"],
  ] as const;

  it.effect.each(formats)(
    "stops a job %s if its view or a table changed before the first batch",
    ([, format]) =>
      Effect.gen(function* () {
        const { create, job, migrate, stored, fs, dir, edit } = yield* project;
        yield* create(format);
        const changes = [
          ["source", "ALTER TABLE events ADD COLUMN extra UInt8", "events"],
          [
            "destination",
            "ALTER TABLE counts MODIFY TTL toDate(id) + INTERVAL 100 YEAR",
            "counts",
          ],
          ["view", query("sum(id)"), "counts_mv"],
        ] as const;
        for (const [name, sql, object] of changes) {
          const id = yield* migrate(name, sql);
          yield* job(
            "run",
            new RegExp(
              `${object} changed after this job was created, in ${id}\\..*create the job again`,
            ),
          );
          expect(yield* stored).toEqual([{ n: 0 }]);
          if (name === "view") break;
          yield* fs.remove(join(dir, "backfills/job"), { recursive: true });
          yield* create(format);
        }
        // The documented way to accept a change before any row is copied.
        yield* edit((spec) => ({ ...spec, checked: undefined }));
        expect((yield* job("run")).state).toBe("verified");
      }),
  );

  it.effect.each(formats)(
    "compares only the view of a job %s after a batch",
    ([, format]) =>
      Effect.gen(function* () {
        const { create, job, migrate, stored, exec, edit } = yield* project;
        yield* create(format);
        yield* job("run", undefined, "--batches", "1");
        yield* migrate("query", query("sum(id)"));
        const refused = yield* Effect.flip(job("resume"));
        expect(String(refused)).toMatch(/counts_mv changed .*Restore/);
        expect(String(refused)).not.toMatch(/"checked"/);
        expect(yield* stored).toEqual([{ n: 2 }]);
        yield* migrate("back", query("count()"));
        // The field is no part of the job's revision.
        yield* edit(({ checked, ...spec }) => ({ checked, ...spec }));
        expect((yield* job("resume")).state).toBe("verified");
        yield* edit((spec) => ({ ...spec, checked: undefined }));
        expect((yield* exec(["backfill", "status", "job"])).state).toBe(
          "verified",
        );
      }),
  );

  it.effect.each(formats)(
    "does not verify a job %s whose view changed during the run",
    ([, format]) =>
      Effect.gen(function* () {
        const { create, job, command, rows, fs, dir, exec } = yield* project;
        yield* create(format);
        // Leave time to change the view between the insert and the last check.
        const path = join(dir, "backfills/job/verify.sql");
        yield* fs.writeFileString(
          path,
          (yield* fs.readFileString(path)).replace(
            / AS ok\s*$/,
            " AND sleep(1) = 0 AS ok",
          ),
        );
        const changed = rows("SELECT toUInt32(count()) AS n FROM counts").pipe(
          Effect.filterOrFail((r) => (r[0] as { n: number }).n > 0),
          Effect.retry(Schedule.spaced("50 millis")),
          Effect.andThen(command(query("sum(id)"))),
        );
        yield* Effect.all(
          [job("run", /counts_mv changed while the job was running/), changed],
          { concurrency: 2 },
        );
        expect((yield* exec(["backfill", "status", "job"])).state).toBe(
          "paused",
        );
        yield* command(query("count()"));
        expect((yield* job("resume")).state).toBe("verified");
      }),
  );

  const insert = /^INSERT INTO `?counts/;
  const command = "backfill run job --ingestion-paused --json".split(" ");
  // Runs the job, and `change` between the start of its insert and the insert.
  const runWith = <E, R>(
    p: Effect.Success<typeof project>,
    change: Effect.Effect<unknown, E, R>,
  ) =>
    Effect.gen(function* () {
      const slow = yield* hold(p.url, (sql) => insert.test(sql));
      const done = start(p, slow.url, command);
      yield* slow.waiting;
      yield* change;
      slow.release();
      return yield* Effect.promise(() => done);
    });
  const again = (table: string, column: string) =>
    `ALTER TABLE ${table} ADD COLUMN ${column} UInt8;\nALTER TABLE ${table} DROP COLUMN ${column}`;
  const unverified =
    /Every batch is written, but this run did not record the job as verified/;

  it.effect.each(
    formats.flatMap(([label, format]) =>
      (
        [
          ["source", again("events", "extra")],
          ["destination", again("counts", "extra")],
          ["view", query("count()")],
        ] as const
      ).map(([object, sql]) => [label, object, format, sql] as const),
    ),
  )(
    "does not verify a job %s if a migration left its %s looking the same",
    ([, , format, sql]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        const output = yield* runWith(p, p.migrate("same", sql));
        expect(output).toMatch(/A migration ran on .*: \d+_same/);
        expect(output).toMatch(unverified);
        const written = yield* p.rows("SELECT * FROM counts ORDER BY id");
        expect(written).toHaveLength(3);
        expect(yield* p.job("resume")).toMatchObject({ state: "verified" });
        expect(yield* p.rows("SELECT * FROM counts ORDER BY id")).toEqual(
          written,
        );
      }),
  );

  it.effect.each(formats)(
    "resumes a job %s once the earlier schema is back",
    ([, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        const output = yield* runWith(
          p,
          p.migrate("add", "ALTER TABLE events ADD COLUMN extra UInt8"),
        );
        expect(output).toMatch(/A migration ran on .*: \d+_add/);
        expect(output).toMatch(unverified);
        if (format) yield* p.job("resume", /Restore the original schema/);
        yield* p.migrate("drop", "ALTER TABLE events DROP COLUMN extra");
        expect(yield* p.job("resume")).toMatchObject({ state: "verified" });
        expect(yield* p.stored).toEqual([{ n: 3 }]);
      }),
  );

  // Its first statement is about another table.
  it.effect.each(
    formats.flatMap(([label, format]) =>
      (["before", "during"] as const).map(
        (when) => [label, when, format] as const,
      ),
    ),
  )(
    "does not verify a job %s if a migration began %s the run and goes on",
    ([, when, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        yield* p.addMigration(
          "both",
          "CREATE TABLE other (id UInt8) ENGINE = Memory;\n" +
            again("events", "extra"),
        );
        const { confirmation } = yield* p.exec(["migrate", "plan"]);
        const next = yield* hold(
          p.url,
          (sql) => /_both[^"]*#0*2"/.test(sql) && STARTED.test(sql),
        );
        const begin = Effect.gen(function* () {
          const applied = start(p, next.url, [
            "migrate",
            "apply",
            "--confirm",
            confirmation,
          ]);
          yield* next.waiting;
          return applied;
        }).pipe(Effect.map((applied) => ({ applied })));
        const early = when === "before" ? yield* begin : undefined;
        let late: typeof early;
        const output = yield* runWith(
          p,
          Effect.gen(function* () {
            if (!early) late = yield* begin;
          }),
        );
        expect(output).toMatch(/has not finished: \d+_both/);
        expect(output).toMatch(unverified);
        next.release();
        yield* Effect.promise(() => (early ?? late)!.applied);
        expect(yield* p.job("resume")).toMatchObject({ state: "verified" });
      }),
  );

  it.effect("does not verify again if a migration ran during reverify", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.create(" --strategy range");
      yield* p.job("run");
      yield* p.migrate("add", "ALTER TABLE events ADD COLUMN extra UInt8");
      let checked = false;
      const slow = yield* hold(p.url, (sql) => {
        checked ||= /^SELECT[^]* AS ok\s*$/.test(sql);
        return checked && sql.includes(` FROM ${p.journal} WHERE project`);
      });
      const done = start(
        p,
        slow.url,
        "backfill reverify job --ingestion-paused --json".split(" "),
      );
      yield* slow.waiting;
      yield* p.migrate("drop", "ALTER TABLE events DROP COLUMN extra");
      slow.release();
      const output = yield* Effect.promise(() => done);
      expect(output).toMatch(/A migration ran on .*: \d+_drop/);
      expect(output).toMatch(unverified);
    }),
  );

  // One record covers all statements of the adopted schema.
  it.effect("verifies a job on an adopted schema", () =>
    Effect.gen(function* () {
      const p = yield* emptyProject;
      yield* p.command(
        "CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id",
      );
      for (const sql of counts.split("\n")) yield* p.command(sql.slice(0, -1));
      yield* p.fs.remove(join(p.dir, "schema"), { recursive: true });
      yield* p.exec(["migrate", "adopt"]);
      yield* p.exec(["migrate", "adopt", "--apply"]);
      yield* p.exec(
        "backfill create job --view counts_mv --from 1 --to 9 --batch-size 4 --strategy range".split(
          " ",
        ),
      );
      expect(
        yield* p.exec([...command.slice(0, 3), "--ingestion-paused"]),
      ).toMatchObject({ state: "verified" });
    }),
  );

  it.effect.each(formats)(
    "verifies a job %s after migrations that can't affect it, if it knows them",
    ([, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        // The new name of the column is also the name of the source.
        const other =
          "CREATE TABLE other (id UInt8) ENGINE = MergeTree ORDER BY tuple();\nALTER TABLE other RENAME COLUMN id TO events";
        const change = Effect.gen(function* () {
          yield* p.migrate("other", other);
          const waits = yield* p.addMigration("waits", again("events", "x"));
          yield* p.fs.writeFileString(
            join(p.migrations, waits, "requires.json"),
            '{"backfill":"job"}',
          );
          yield* apply(p.exec, /backfill/);
        });
        expect(JSON.parse(yield* runWith(p, change))).toMatchObject({
          state: "verified",
        });
        yield* apply(p.exec);
        expect((yield* p.exec(["migrate", "status"])).pending).toBe(0);
      }),
  );

  it.effect.each(
    formats.flatMap(([label, format]) =>
      (["is not", "has other SQL"] as const).map(
        (how) => [label, how, format] as const,
      ),
    ),
  )(
    "does not verify a job %s after a migration that %s in the checkout",
    ([, how, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        const change = Effect.gen(function* () {
          const id = yield* p.migrate("other", again("events", "extra"));
          const path = join(p.migrations, id);
          if (how === "is not") yield* p.fs.remove(path, { recursive: true });
          else
            yield* p.fs.writeFileString(
              join(path, "migration.sql"),
              again("other", "extra"),
            );
        });
        const output = yield* runWith(p, change);
        expect(output).toMatch(/A migration ran on .*: \d+_other/);
        expect(output).toMatch(unverified);
      }),
  );

  it.effect.each(
    formats.flatMap(([label, format]) =>
      (["can't read", "no longer finds"] as const).map(
        (how) => [label, how, format] as const,
      ),
    ),
  )("does not verify a job %s if it %s the migrations", ([, how, format]) =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.create(format);
      let written = false;
      const { url } = yield* proxy(p.url, {
        rules: [
          {
            match: ({ sql }) => {
              written ||= insert.test(sql);
              return (
                written &&
                (how === "can't read"
                  ? sql.includes(` FROM ${p.journal} WHERE`)
                  : new RegExp(`^EXISTS TABLE ${p.journal}\\b`).test(sql))
              );
            },
            fault:
              how === "can't read"
                ? { status: 500 }
                : { rewrite: (sql) => sql.replace(p.journal, "$&_gone") },
          },
        ],
      });
      const output = yield* Effect.promise(() => start(p, url, command));
      expect(output).toMatch(/Cannot read the migration journal again/);
      expect(output).toMatch(unverified);
      expect(yield* p.job("resume")).toMatchObject({ state: "verified" });
    }),
  );

  it.effect("runs a job at its gate on a new database", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.create();
      // One migration waits for the job. A later one changes the view.
      const waiting = yield* p.addMigration(
        "waits",
        "ALTER TABLE events ADD COLUMN extra UInt8",
      );
      yield* p.fs.writeFileString(
        join(p.migrations, waiting, "requires.json"),
        '{"backfill":"job"}',
      );
      yield* p.addMigration("later", query("sum(id)"));
      const on = (url: string): Exec =>
        Effect.fn(function* (args, failure) {
          const result = yield* run(
            ["node", cli, ...args, p.migrations, "--json"],
            url,
            failure,
            p.cwd,
          );
          return result && JSON.parse(result.stdout);
        });
      const start = ["backfill", "run", "job", "--ingestion-paused"];
      const gated = on((yield* database).url);
      yield* apply(gated, /backfill/);
      expect((yield* gated(start)).state).toBe("verified");
      yield* apply(gated);
      expect((yield* gated(["migrate", "status"])).pending).toBe(0);
      // Without a gate, all migrations run before the job.
      yield* p.fs.remove(join(p.migrations, waiting, "requires.json"));
      const ungated = on((yield* database).url);
      yield* apply(ungated);
      yield* ungated(
        start,
        /events and counts_mv changed .*also happens on a new database/,
      );
    }),
  );

  it.effect("lets reverify and plan say what they do not compare", () =>
    Effect.gen(function* () {
      const { create, job, migrate, exec, edit, url, cwd, migrations } =
        yield* project;
      yield* create();
      const plan = Effect.fn(function* () {
        const { stdout } = (yield* run(
          ["node", cli, "backfill", "plan", "job", migrations],
          url,
          undefined,
          cwd,
        ))!;
        return stdout;
      });
      expect(yield* plan()).toContain("This plan does not compare the view");
      yield* job("run");
      yield* migrate("query", query("sum(id)"));
      yield* migrate("table", "ALTER TABLE counts ADD COLUMN extra UInt8");
      expect((yield* exec(["backfill", "status", "job"])).state).toBe(
        "needs verification",
      );
      expect((yield* job("reverify")).state).toBe("verified");
      yield* edit((spec) => ({ ...spec, checked: undefined }));
      expect(yield* plan()).toContain('This job has no "checked" definitions');
    }),
  );
});
