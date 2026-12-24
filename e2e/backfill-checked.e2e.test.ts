import { Effect, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { run, cli } from "./fixtures.ts";
import { hold, start, STARTED } from "./hold.ts";
import { proxy } from "./proxy.ts";
import { database, fixture, serverTests } from "./server.ts";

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

  type Project = Effect.Success<typeof project>;
  // The last read of the migration journal, after every check of the rows.
  const lastRead = (p: Project) => {
    let checked = false;
    return (sql: string) => {
      checked ||= /^SELECT[^]*\sAS ok\s*$/.test(sql);
      return checked && sql.includes(` FROM ${p.journal} WHERE project`);
    };
  };
  const during = <E, R>(
    p: Project,
    action: string,
    change: Effect.Effect<unknown, E, R>,
    only?: "stdout",
  ) =>
    Effect.gen(function* () {
      const slow = yield* hold(p.url, lastRead(p));
      const done = start(
        p,
        slow.url,
        `backfill ${action} job --ingestion-paused --json`.split(" "),
        only,
      );
      yield* slow.waiting;
      yield* change;
      slow.release();
      return yield* Effect.promise(() => done);
    });
  const unverified = /this run did not record the job as verified/;
  const waits = Effect.fn(function* (p: Project, name: string, sql: string) {
    const id = yield* p.addMigration(name, sql);
    yield* p.fs.writeFileString(
      join(p.migrations, id, "requires.json"),
      '{"backfill":"job"}',
    );
  });

  it.effect.each(formats)(
    "resumes a job %s once after a migration on another table",
    ([, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        const other = "CREATE TABLE other (id UInt8) ENGINE = Memory";
        const output = yield* during(p, "run", p.migrate("other", other));
        expect(output).toMatch(/A migration ran in the meantime: \d+_other/);
        expect(output).toMatch(unverified);
        expect(yield* p.job("resume")).toMatchObject({ state: "verified" });
        expect(yield* p.stored).toEqual([{ n: 3 }]);
      }),
  );

  it.effect.each(formats)(
    "verifies a job %s although a migration waits for it",
    ([, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        yield* waits(p, "waits", "ALTER TABLE events ADD COLUMN extra UInt8");
        const output = yield* during(
          p,
          "run",
          apply(p.exec, /backfill/),
          "stdout",
        );
        expect(JSON.parse(output)).toMatchObject({ state: "verified" });
        yield* apply(p.exec);
        expect((yield* p.exec(["migrate", "status"])).pending).toBe(0);
      }),
  );

  it.effect.each(formats)(
    "does not verify a job %s after another view wrote the same rows again",
    ([, format]) =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(format);
        const change = Effect.gen(function* () {
          yield* p.migrate(
            "view",
            "CREATE MATERIALIZED VIEW other_mv REFRESH EVERY 1 YEAR APPEND TO counts AS SELECT id, count() AS n FROM events GROUP BY id",
          );
          yield* p.stored.pipe(
            Effect.filterOrFail(([r]) => (r as { n: number }).n === 6),
            Effect.retry(Schedule.spaced("50 millis")),
          );
        });
        expect(yield* during(p, "run", change)).toMatch(unverified);
        yield* p.job("resume", /erification failed/);
      }),
  );

  it.effect(
    "finishes reverify when a migration that waits stopped halfway",
    () =>
      Effect.gen(function* () {
        const p = yield* project;
        yield* p.create(" --strategy range");
        yield* p.job("run");
        yield* waits(
          p,
          "waits",
          "ALTER TABLE events ADD COLUMN extra UInt8;\nALTER TABLE events ADD COLUMN more UInt8",
        );
        // The second statement is never sent.
        const { url } = yield* proxy(p.url, {
          rules: [
            {
              match: ({ sql }) =>
                STARTED.test(sql) && /_waits[^"]*#0*2"/.test(sql),
              fault: "close",
            },
          ],
        });
        yield* Effect.promise(() => start(p, url, ["migrate", "apply"]));
        expect((yield* p.exec(["migrate", "status"])).pending).toBe(1);
        yield* apply(p.exec, /[Rr]everify/);
        expect(yield* p.job("reverify")).toMatchObject({ state: "verified" });
        yield* apply(p.exec);
        expect((yield* p.exec(["migrate", "status"])).pending).toBe(0);
      }),
  );

  it.effect("does not verify again if a migration ran during reverify", () =>
    Effect.gen(function* () {
      const p = yield* project;
      yield* p.create(" --strategy range");
      yield* p.job("run");
      yield* p.migrate("add", "ALTER TABLE events ADD COLUMN extra UInt8");
      const output = yield* during(
        p,
        "reverify",
        p.migrate("more", "ALTER TABLE events ADD COLUMN more UInt8"),
      );
      expect(output).toMatch(/in the meantime: \d+_more/);
      expect(output).toMatch(unverified);
      expect(yield* p.job("reverify")).toMatchObject({ state: "verified" });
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
      let checked = false;
      const { url } = yield* proxy(p.url, {
        rules: [
          {
            match: ({ sql }) => {
              checked ||= /^SELECT[^]*\sAS ok\s*$/.test(sql);
              return (
                checked &&
                (how === "can't read"
                  ? sql.includes(` FROM ${p.journal} WHERE project`)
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
      const output = yield* Effect.promise(() =>
        start(p, url, "backfill run job --ingestion-paused --json".split(" ")),
      );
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
