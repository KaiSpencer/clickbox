import { Effect, Schedule } from "effect";
import { expect } from "@effect/vitest";
import { join } from "node:path";
import { run, cli } from "./fixtures.ts";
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
      yield* migrate(
        "bytes",
        "CREATE TABLE raw (id UInt32) ENGINE = MergeTree ORDER BY id COMMENT '\\xFF';" +
          counts
            .replaceAll("counts", "raws")
            .replace("events", "raw")
            .replace(/;$/, ""),
      );
      const { stdout } = (yield* run(
        [
          "node",
          cli,
          ..."backfill create raws --view raws_mv --from 1 --to 9 --batch-size 4".split(
            " ",
          ),
          migrations,
        ],
        url,
        undefined,
        cwd,
      ))!;
      expect(stdout).toContain("bytes that are not UTF-8");
    }),
  );
});
