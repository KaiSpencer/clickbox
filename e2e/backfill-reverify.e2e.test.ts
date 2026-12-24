import { join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { hold, start } from "./hold.ts";
import { fixture, serverTests } from "./server.ts";

const view = (query = "sum(amount) AS total") =>
  `CREATE MATERIALIZED VIEW totals_mv TO totals AS SELECT id, count() AS n, ${query}, max(seen) AS last FROM sales GROUP BY id`;
const extra = "ALTER TABLE sales ADD COLUMN extra UInt8";
// A column that a view reads can only change without the view.
const without = (...sql: string[]) => ["DROP VIEW totals_mv", ...sql, view()];
const again = (column: string, definition: string) =>
  without(
    `ALTER TABLE sales DROP COLUMN ${column}`,
    `ALTER TABLE sales ADD COLUMN ${column} ${definition}`,
    extra,
  );

serverTests("First verification after a schema change", (it) => {
  // A job whose batches are all checked when `change` is applied, and that has
  // not been verified as a whole.
  const changed = Effect.fn(function* (
    change: readonly string[],
    options: { amount?: number; checked?: boolean } = {},
  ) {
    const f = yield* fixture;
    const migrate = Effect.fn(function* (
      name: string,
      sql: readonly string[],
      failure?: RegExp,
    ) {
      if (sql.length) yield* f.addMigration(name, sql.join(";\n"));
      const { confirmation } = yield* f.exec(["migrate", "plan"]);
      return yield* f.exec(
        [
          "migrate",
          "apply",
          ...(confirmation ? ["--confirm", confirmation] : []),
        ],
        failure,
      );
    });
    yield* migrate("sales", [
      "CREATE TABLE sales (id UInt32 DEFAULT length(note), note String EPHEMERAL, raw UInt32, amount UInt32 DEFAULT raw, seen DateTime('UTC') DEFAULT now()) ENGINE = MergeTree ORDER BY id",
      "CREATE TABLE totals (id UInt32, n SimpleAggregateFunction(sum, UInt64), total SimpleAggregateFunction(sum, UInt64), last SimpleAggregateFunction(max, DateTime('UTC')) DEFAULT now()) ENGINE = AggregatingMergeTree ORDER BY id",
    ]);
    yield* f.command(
      `INSERT INTO sales (id, amount) SELECT number % 7 + 1, ${options.amount ?? 3} FROM numbers(20)`,
    );
    yield* migrate("view", [view()]);
    yield* f.exec(
      "backfill create job --view totals_mv --from 1 --to 9 --batch-size 4 --strategy range".split(
        " ",
      ),
    );
    if (options.checked === false) {
      const path = join(f.dir, "backfills/job/backfill.json");
      const { checked: _, ...spec } = JSON.parse(
        yield* f.fs.readFileString(path),
      );
      yield* f.fs.writeFileString(path, JSON.stringify(spec));
    }
    const job = (action: string, failure?: RegExp) =>
      f.exec(
        [
          "backfill",
          action,
          "job",
          ...(action === "status" ? [] : ["--ingestion-paused"]),
        ],
        failure,
      );
    // The last check of the rows has the name of no batch.
    let checks = 0;
    const slow = yield* hold(f.url, (sql) => {
      if (/\sAS ok\s*$/.test(sql)) checks++;
      return checks > 2 && sql.includes(` FROM ${f.journal} WHERE project`);
    });
    const done = start(
      f,
      slow.url,
      "backfill run job --ingestion-paused --json".split(" "),
    );
    yield* slow.waiting;
    yield* migrate("change", change);
    slow.release();
    expect(yield* Effect.promise(() => done)).toMatch(
      /in the meantime: .*_change.*reverify if it says/,
    );
    // `last` can read as now() after it was added again.
    const stored = f.rows("SELECT id, n, total FROM totals ORDER BY id");
    return { ...f, job, migrate, stored, copied: yield* stored };
  });

  it.effect("verifies a job after its source got an unused column", () =>
    Effect.gen(function* () {
      const p = yield* changed([extra]);
      const status = p.job("status");
      expect(yield* status).toMatchObject({
        state: "needs verification",
        completed: 2,
      });
      yield* p.job("resume", /schema changed.*backfill reverify job/);
      const id = yield* p.addMigration(
        "gated",
        "CREATE VIEW v AS SELECT 1 AS n",
      );
      yield* p.fs.writeFileString(
        join(p.migrations, id, "requires.json"),
        '{"backfill":"job"}',
      );
      yield* p.migrate("", [], /Reverify with clickbox backfill reverify job/);
      expect(yield* p.job("reverify")).toMatchObject({ state: "verified" });
      expect(yield* status).toMatchObject({ state: "verified" });
      yield* p.migrate("", []);
      // From here on it is like any other verified job.
      yield* p.migrate("index", [
        "ALTER TABLE sales ADD INDEX i amount TYPE minmax",
      ]);
      expect(yield* status).toMatchObject({ state: "needs verification" });
      expect(yield* p.job("reverify")).toMatchObject({ state: "verified" });
      // Nothing has checked the job as a whole against the first schema.
      yield* p.migrate("back", [
        "ALTER TABLE sales DROP INDEX i",
        "ALTER TABLE sales DROP COLUMN extra",
      ]);
      expect(yield* status).toMatchObject({ state: "paused", completed: 2 });
      expect(yield* p.job("resume")).toMatchObject({ state: "verified" });
      expect(yield* p.stored).toEqual(p.copied);
    }),
  );

  it.effect.each([
    [
      "the type of a used column",
      without("ALTER TABLE sales MODIFY COLUMN amount UInt64"),
      /Column amount of sales, which this job uses, has another type now/,
    ],
    [
      "the default of a used column",
      without("ALTER TABLE sales MODIFY COLUMN amount UInt32 DEFAULT 5"),
      /Column amount of sales, which this job uses, has another default/,
    ],
    [
      "a new column with a name that the job uses",
      ["ALTER TABLE sales ADD COLUMN total UInt8"],
      /Column total of sales, which this job uses, is new/,
    ],
    [
      "the type of a column that the default of a used column reads",
      without(
        "ALTER TABLE sales DROP COLUMN amount",
        "ALTER TABLE sales MODIFY COLUMN raw UInt64",
        "ALTER TABLE sales ADD COLUMN amount UInt32 DEFAULT raw AFTER raw",
      ),
      /Column raw of sales, which this job uses, has another type now/,
    ],
    [
      "an index of the source",
      ["ALTER TABLE sales ADD INDEX i amount TYPE minmax"],
      /More than the columns of sales changed/,
    ],
    [
      "a used column that was added again with now()",
      again("seen", "DateTime('UTC') DEFAULT now()"),
      /seen was added to sales or redefined after the table was created/,
    ],
    [
      "the destination",
      [
        "ALTER TABLE totals ADD COLUMN extra SimpleAggregateFunction(sum, UInt64)",
      ],
      /totals changed after this job was created, in \d+_change/,
    ],
    [
      "a column of the destination that was added again with now()",
      without(
        "ALTER TABLE totals DROP COLUMN last",
        "ALTER TABLE totals ADD COLUMN last SimpleAggregateFunction(max, DateTime('UTC')) DEFAULT now()",
        extra,
      ),
      /last was added to totals or redefined after the table was created/,
    ],
    [
      "the view",
      [
        extra,
        "ALTER TABLE totals_mv MODIFY QUERY SELECT id, count() AS n, sum(id) AS total, max(seen) AS last FROM sales GROUP BY id",
      ],
      /totals_mv changed after this job was created/,
    ],
    [
      "the values of a column that was added again",
      again("amount", "UInt32 DEFAULT raw AFTER raw"),
      /Full-range verification failed/,
    ],
  ] as const)("does not verify a job after a change to %s", ([, sql, reason]) =>
    Effect.gen(function* () {
      const p = yield* changed(sql);
      expect(yield* p.job("status")).toMatchObject({
        state: "needs verification",
      });
      yield* p.job("reverify", reason);
      expect(yield* p.job("status")).toMatchObject({
        state: "needs verification",
      });
      expect(yield* p.stored).toEqual(p.copied);
    }),
  );

  it.effect(
    "verifies a job if a column that was added again has its values",
    () =>
      Effect.gen(function* () {
        const p = yield* changed(
          again("amount", "UInt32 DEFAULT raw AFTER raw"),
          {
            amount: 0,
          },
        );
        expect(yield* p.job("reverify")).toMatchObject({ state: "verified" });
      }),
  );

  it.effect("does not verify a job without stored definitions", () =>
    Effect.gen(function* () {
      const p = yield* changed([extra], { checked: false });
      yield* p.job("reverify", /no .+checked.+ definitions/);
    }),
  );

  it.effect("does not verify a job whose view changes during reverify", () =>
    Effect.gen(function* () {
      const p = yield* changed([extra]);
      const slow = yield* hold(p.url, (sql) => /\sAS ok\s*$/.test(sql));
      const done = start(
        p,
        slow.url,
        "backfill reverify job --ingestion-paused --json".split(" "),
      );
      yield* slow.waiting;
      yield* p.command(
        "ALTER TABLE totals_mv MODIFY QUERY SELECT id, count() AS n, sum(id) AS total, max(seen) AS last FROM sales GROUP BY id",
      );
      slow.release();
      expect(yield* Effect.promise(() => done)).toMatch(
        /totals_mv changed while the job was running/,
      );
      expect(yield* p.job("status")).toMatchObject({
        state: "needs verification",
      });
    }),
  );
});
