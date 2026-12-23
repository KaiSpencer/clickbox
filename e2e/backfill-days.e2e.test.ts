import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { proxy } from "./proxy.ts";
import { clickboxJson } from "./fixtures.ts";
import {
  createUsers,
  database,
  fixture,
  role,
  serverTests,
  since,
} from "./server.ts";
import { userName } from "./setup.ts";

// Applies tables and a view, and creates a job for the view.
const project = Effect.fn(function* (options: {
  readonly column: string;
  readonly key: string;
  readonly partition?: string;
  readonly engine?: string;
  readonly totals?: readonly [columns: string, query: string];
  readonly create: string;
}) {
  const f = yield* fixture;
  const [columns, query] = options.totals ?? ["n UInt64", "count() AS n"];
  const daily = (name: string) =>
    `CREATE TABLE ${name} (day Date, ${columns}) ENGINE = ${options.engine ?? "MergeTree"} ORDER BY day;
     CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT ${options.key} AS day, ${query} FROM sales GROUP BY day;`;
  yield* f.file(
    "schema/sales.sql",
    `CREATE TABLE sales (ts ${options.column}, id UInt32, amount Int32) ENGINE = MergeTree ${options.partition ?? ""} ORDER BY ts;
     ${daily("daily")} ${daily("viewed")}`,
  );
  yield* f.exec(["migrate", "generate", "sales"]);
  yield* f.exec(["migrate", "apply"]);
  const created = yield* f.exec(
    `backfill create job --view daily_mv ${options.create}`.split(" "),
  );
  const job = (action: string, url = f.url, failure?: RegExp, more = "") =>
    clickboxJson(
      [
        "backfill",
        action,
        "job",
        "--ingestion-paused",
        ...more.split(" ").filter(Boolean),
        f.migrations,
      ],
      url,
      failure,
      f.cwd,
    );
  return {
    ...f,
    created: created as { sql: string; verify: string },
    job,
    // Rows of the job in the journal, without what differs on each run.
    journaled: f.rows(
      `SELECT path, toString(phase) AS phase FROM ${f.backfills} ORDER BY path, phase`,
    ) as Effect.Effect<{ path: string; phase: string }[], unknown>,
    stored: f.rows(
      "SELECT day, toUInt32(sum(n)) AS n FROM daily GROUP BY day ORDER BY day",
    ),
  };
});

// Loads a table again in a session with this time zone, which its DateTime
// columns without one then use. A restarted server does the same with its own.
const reload = Effect.fn(function* (url: string, table: string, zone: string) {
  const client = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createClient({ url, clickhouse_settings: { session_timezone: zone } }),
    ),
    (c) => Effect.promise(() => c.close()),
  );
  for (const query of [`DETACH TABLE ${table} SYNC`, `ATTACH TABLE ${table}`])
    yield* Effect.tryPromise(() => client.command({ query }));
});
// The first line of verify.sql, not of the check before the first batch.
const verifying = /^SELECT NOT EXISTS \(\s+-- Groups/;
// The comparison with a read of the whole table.
const comparing = /^SELECT \(SELECT countIf/;
const asksZone = "timeZoneOf(any(ts))";
// Another answer to that question, also for no rows.
const answers = (zone: string) => (sql: string) =>
  sql.replace(asksZone, `if(count() >= 0, '${zone}', '')`);

serverTests("Days of a backfill", (it) => {
  // Days around the two clock changes in New York in 2025. There, 9 March has 23
  // hours and 2 November has 25.
  const seasons = {
    spring: { from: "2025-03-07", to: "2025-03-12", start: 1741305600 },
    autumn: { from: "2025-10-31", to: "2025-11-05", start: 1761868800 },
  };
  const states = [
    "n SimpleAggregateFunction(sum, UInt64), total AggregateFunction(sum, Int32), ids AggregateFunction(uniqExact, UInt32)",
    "count() AS n, sumState(amount) AS total, uniqExactState(id) AS ids",
  ] as const;
  const newYork = "DateTime('America/New_York')";
  const named = "toDate(ts, 'America/New_York')";
  it.effect.each([
    [newYork, "toDate(ts)", "SummingMergeTree", "", "spring"],
    [newYork, "toDate(ts)", "SummingMergeTree", "", "autumn"],
    [newYork, "toDate(ts)", "MergeTree", "toYYYYMM(ts)", "autumn"],
    [
      "DateTime('Asia/Tokyo')",
      "toDate(ts)",
      "MergeTree",
      "toDate(ts)",
      "spring",
    ],
    [
      "DateTime('UTC')",
      "toDate(ts)",
      "AggregatingMergeTree",
      "toYYYYMMDD(ts)",
      "spring",
    ],
    ["DateTime", "toDate(ts)", "AggregatingMergeTree", "", "autumn"],
    ["DateTime", named, "AggregatingMergeTree", "", "spring"],
    ["DateTime('Asia/Tokyo')", named, "MergeTree", "", "autumn"],
  ] as const)(
    "copies %s by %s into %s like the view does, partitioned by '%s', in %s",
    ([column, key, engine, partition, season]) =>
      Effect.gen(function* () {
        const { from, to, start } = seasons[season];
        const range = `--from ${from} --to ${to}`;
        const f = yield* project({
          column,
          key,
          engine,
          partition: partition && "PARTITION BY " + partition,
          totals: engine === "AggregatingMergeTree" ? states : undefined,
          create:
            range +
            (partition
              ? " --strategy partition"
              : " --strategy range --batch-size 1"),
        });
        // Every half hour for a week, so some rows are outside the job.
        yield* f.command(
          `INSERT INTO sales SELECT toDateTime(${start} - 86400 + number * 1800, 'UTC'), number % 7, number % 7 - 3 FROM numbers(336)`,
        );
        yield* f.command("TRUNCATE TABLE daily");
        const server = yield* proxy(f.url);
        expect((yield* f.job("run", server.url)).state).toBe("verified");
        // Both comparisons use the filter and the bounds of the final check.
        const final = server.sent(verifying).at(-1)!;
        const filter = /FROM sales\s+WHERE (.*?)\s+GROUP BY/s.exec(
          final.sql,
        )![1]!;
        const compared = server.sent(comparing);
        expect(compared).toHaveLength(2);
        for (const { sql, params } of compared) {
          expect(sql).toContain(`FROM sales WHERE ${filter})`);
          expect(sql.split(filter)).toHaveLength(4);
          for (const bound of ["param_from", "param_to"])
            expect(params.get(bound)).toBe(final.params.get(bound));
        }
        const totals =
          engine === "AggregatingMergeTree"
            ? "sum(n) AS n, sumMerge(total) AS total, uniqExactMerge(ids) AS ids"
            : "sum(n) AS n";
        const read = (table: string) =>
          f.rows(
            `SELECT day, ${totals} FROM ${table} WHERE day >= '${from}' AND day < '${to}' GROUP BY day ORDER BY day`,
          );
        const copied = yield* read("daily");
        expect(copied.length).toBe(5);
        expect(copied).toEqual(yield* read("viewed"));
        // The check fails for a missing and for a repeated day.
        const ok = Effect.map(
          f.rows(
            f.created.verify
              .replaceAll("{from:Date}", `toDate('${from}')`)
              .replaceAll("{to:Date}", `toDate('${to}')`),
          ),
          ([row]) => Boolean((row as { ok: unknown }).ok),
        );
        expect(yield* ok).toBe(true);
        yield* f.command(
          `INSERT INTO daily SELECT * FROM viewed WHERE day = toDate('${from}') + 2`,
        );
        expect(yield* ok).toBe(false);
        yield* f.command("TRUNCATE TABLE daily");
        yield* f.command(
          `INSERT INTO daily SELECT * FROM viewed WHERE day >= '${from}' AND day < toDate('${to}') - 1`,
        );
        expect(yield* ok).toBe(false);
      }),
  );

  const plain = {
    column: "DateTime",
    key: "toDate(ts)",
    create: "--from 2025-01-01 --to 2025-01-04 --strategy range --batch-size 1",
  };
  // The first two days have rows only at 12:00 UTC, which is the same day in
  // both zones. The last day has rows at every hour.
  const rows =
    "INSERT INTO sales SELECT toDateTime('2025-01-01 00:00:00', 'UTC') + number * 3600, number, 1 FROM numbers(72) WHERE number >= 48 OR number % 24 = 12";
  const filled = Effect.gen(function* () {
    const f = yield* project(plain);
    yield* f.command(rows);
    yield* f.command("TRUNCATE TABLE daily");
    const zone = (name: string) => reload(f.url, "sales", name);
    yield* zone("UTC");
    return { ...f, zone };
  });
  const changed =
    /daily already has rows of this job, but they are not verified\. The time zone of sales\.ts was UTC when this job started and is now Asia\/Tokyo.*set it back and re(sume|verify)\. Otherwise empty daily and create a new job under another name/;
  const days = [
    { day: "2025-01-01", n: 1 },
    { day: "2025-01-02", n: 1 },
  ];

  it.effect("stops if the column's time zone changes between two batches", () =>
    Effect.gen(function* () {
      const { job, zone, stored, journaled } = yield* filled;
      yield* job("run", undefined, undefined, "--batches 2");
      yield* zone("Asia/Tokyo");
      yield* job("resume", undefined, changed);
      expect(yield* stored).toEqual(days);
      expect(
        (yield* journaled).filter((e) => e.path.includes("/zone/")),
      ).toEqual([{ path: "job/v2/zone/UTC", phase: "accepted" }]);
      // With the old zone back, the job finishes with every row.
      yield* zone("UTC");
      expect((yield* job("resume")).state).toBe("verified");
      expect(yield* stored).toEqual([...days, { day: "2025-01-03", n: 24 }]);
    }),
  );

  // Why the job has to compare the zones: without that, this passes.
  it.effect("would lose rows and still pass its check otherwise", () =>
    Effect.gen(function* () {
      const { job, zone, url, stored } = yield* filled;
      yield* job("run", undefined, undefined, "--batches 2");
      yield* zone("Asia/Tokyo");
      const unnoticed = yield* proxy(url, {
        rules: [
          {
            match: (r) => r.sql.includes(asksZone),
            fault: { rewrite: answers("UTC") },
          },
        ],
      });
      expect((yield* job("resume", unnoticed.url)).state).toBe("verified");
      expect(yield* stored).toEqual([...days, { day: "2025-01-03", n: 15 }]);
    }),
  );

  // Each table has one row, at 01:00 UTC on 1 January, which was stored while
  // that was still 31 December. ClickHouse 26.12 skips rows by more partition
  // keys than earlier versions, and no longer by a set of old days.
  const old = "toDate(ts)";
  const layouts: readonly (readonly [
    storage: string,
    hidden: boolean | "since 26.12" | "before 26.12",
    extra?: string,
  ])[] = [
    [`PARTITION BY ${old} ORDER BY ts`, true],
    ["PARTITION BY toYYYYMMDD(ts) ORDER BY ts", "since 26.12"],
    ["PARTITION BY toYYYYMM(ts) ORDER BY ts", "since 26.12"],
    [`ORDER BY ${old}`, true],
    [`ORDER BY (${old}, ts)`, true],
    ["ORDER BY ts", false],
    ["ORDER BY tuple()", false],
    ["ORDER BY id", true, `INDEX x ${old} TYPE minmax GRANULARITY 1`],
    [
      "ORDER BY id",
      "before 26.12",
      `INDEX x ${old} TYPE set(10) GRANULARITY 1`,
    ],
    // Jobs don't use projections, so old days in one change nothing.
    [
      "ORDER BY id",
      false,
      `PROJECTION p (SELECT ${old}, count() GROUP BY ${old})`,
    ],
    ["ORDER BY id", false, `PROJECTION p (SELECT ts, id ORDER BY ${old})`],
    ["ORDER BY id", false, "PROJECTION p (SELECT ts, count() GROUP BY ts)"],
  ];
  it.effect(
    "stops before it copies if ClickHouse skips rows by their old day",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const recent = yield* since(f.rows, "26.12");
        const skipped = (hidden: (typeof layouts)[number][1]) =>
          typeof hidden === "boolean"
            ? hidden
            : hidden === (recent ? "since 26.12" : "before 26.12");
        const sources = [
          ...layouts.map((l) => ["DateTime", ...l] as const),
          // Another tool can change the time zone in the type.
          ...layouts.slice(0, 6).map((l) => ["DateTime('UTC')", ...l] as const),
        ];
        yield* f.file(
          "schema/sources.sql",
          sources
            .map(
              ([type, storage, , extra], i) =>
                `CREATE TABLE s${i} (ts ${type}, id UInt32${extra ? ", " + extra : ""}) ENGINE = MergeTree ${storage};
                 CREATE TABLE d${i} (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;
                 CREATE MATERIALIZED VIEW v${i} TO d${i} AS SELECT toDate(ts) AS day, count() AS n FROM s${i} GROUP BY day;`,
            )
            .join("\n"),
        );
        yield* f.exec(["migrate", "generate", "sources"]);
        yield* f.exec(["migrate", "apply"]);
        yield* Effect.forEach(
          sources,
          ([type], i) =>
            Effect.gen(function* () {
              const zone = (name: string) =>
                type === "DateTime"
                  ? reload(f.url, "s" + i, name)
                  : f.command(
                      `ALTER TABLE s${i} MODIFY COLUMN ts DateTime('${name}')`,
                    );
              yield* zone("America/New_York");
              yield* f.command(
                `INSERT INTO s${i} SELECT toDateTime('2025-01-01 01:00:00', 'UTC'), number FROM numbers(1000)`,
              );
              yield* f.command("TRUNCATE TABLE d" + i);
              // The query condition cache now knows that no granule matches.
              for (const _ of [1, 2])
                expect(
                  yield* f.rows(
                    `SELECT id FROM s${i} WHERE toDate(ts) >= toDate('2025-01-01') AND toDate(ts) < toDate('2025-01-03')`,
                  ),
                ).toEqual([]);
              yield* zone("UTC");
            }),
          { concurrency: 4 },
        );
        const server = yield* proxy(f.url);
        const results = yield* Effect.forEach(
          sources,
          (_, i) =>
            Effect.gen(function* () {
              yield* f.exec(
                `backfill create j${i} --view v${i} --from 2025-01-01 --to 2025-01-03 --strategy range --batch-size 1`.split(
                  " ",
                ),
              );
              const exit = yield* Effect.exit(
                clickboxJson(
                  [
                    "backfill",
                    "run",
                    "j" + i,
                    "--ingestion-paused",
                    f.migrations,
                  ],
                  server.url,
                  undefined,
                  f.cwd,
                ),
              );
              const [row] = (yield* f.rows(
                `SELECT toUInt32(sum(n)) AS n FROM d${i}`,
              )) as [{ n: number }];
              return exit._tag === "Success"
                ? row.n
                : /Nothing was copied\. ClickHouse skips some rows of s\d+ when it filters by toDate\(ts\)/.test(
                      String(exit.cause),
                    )
                  ? "stopped with " + row.n
                  : String(exit.cause);
            }),
          { concurrency: 3 },
        );
        expect(results).toEqual(
          sources.map(([, , hidden]) =>
            skipped(hidden) ? "stopped with 0" : 1000,
          ),
        );
        const journal = (yield* f.rows(
          `SELECT DISTINCT splitByChar('/', path)[1] AS job FROM ${f.backfills}`,
        )) as { job: string }[];
        for (const [i, [, , hidden]] of sources.entries())
          expect(journal.some((e) => e.job === "j" + i)).toBe(!skipped(hidden));
        // One side of the check reads all rows. A projection would answer it
        // with one row.
        const client = yield* Effect.acquireRelease(
          Effect.sync(() => createClient({ url: f.url })),
          (c) => Effect.promise(() => c.close()),
        );
        // Twice for each job: before and after the copy, or again to be sure.
        const checks = server.sent(comparing);
        expect(checks).toHaveLength(2 * sources.length);
        for (const { sql, params } of checks) {
          const full = /\) = \((SELECT .*?)\) AS ok/s.exec(sql)![1]!;
          const read = yield* Effect.promise(() =>
            client
              .query({
                query: full,
                query_params: { from: "2025-01-01", to: "2025-01-03" },
                format: "JSON",
                clickhouse_settings: Object.fromEntries(
                  [...params].filter(([name]) => name.startsWith("optimize_")),
                ),
              })
              .then((r) => r.json()),
          );
          expect(read.statistics!.rows_read).toBe(1000);
        }
      }),
    120_000,
  );

  it.effect("finds an index that was built again during a pause", () =>
    Effect.gen(function* () {
      const { job, url, command, stored, journaled } = yield* project({
        ...plain,
        column: "DateTime, INDEX x toDate(ts) TYPE minmax GRANULARITY 1",
      });
      yield* reload(url, "sales", "UTC");
      yield* command(
        "INSERT INTO sales SELECT toDateTime('2025-01-03 20:00:00', 'UTC'), number, 1 FROM numbers(1000)",
      );
      yield* command("TRUNCATE TABLE daily");
      yield* job("run", undefined, undefined, "--batches 2");
      // The server runs in another time zone for a while, and merges.
      yield* reload(url, "sales", "Asia/Tokyo");
      yield* job("resume", undefined, changed);
      yield* command("OPTIMIZE TABLE sales FINAL");
      yield* reload(url, "sales", "UTC");
      const skips =
        /daily already has rows of this job, but they are not verified\. ClickHouse skips some rows of sales .*Empty daily, copy sales into a new table and create a new job for that under another name/;
      yield* job("resume", undefined, skips);
      yield* job("resume", undefined, skips);
      expect(yield* stored).toEqual([]);
      expect((yield* journaled).map((e) => e.path)).not.toContain(
        "job/verified",
      );
      // With the index repaired, the check finds what the last batch missed.
      yield* command(
        "ALTER TABLE sales MATERIALIZE INDEX x SETTINGS mutations_sync = 1",
      );
      yield* job("resume", undefined, /Full-range verification failed/);
    }),
  );

  // A job can also group by a day and split its batches by another key.
  for (const [from, order, projection, settings] of [
    [
      "a projection",
      "ts",
      ", PROJECTION p (SELECT toDate(ts), id, count() GROUP BY toDate(ts), id)",
      "optimize_use_projections = 1, force_optimize_projection = 1",
    ],
    [
      "stored order",
      "(toDate(ts), id)",
      "",
      "optimize_aggregation_in_order = 1",
    ],
  ] as const)
    it.effect.skipIf(!createUsers)(`does not take old days from ${from}`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.file(
          "schema/sales.sql",
          `CREATE TABLE sales (ts DateTime, id UInt32${projection}) ENGINE = MergeTree ORDER BY ${order};
         CREATE TABLE daily (day Date, id UInt32, n UInt64) ENGINE = MergeTree ORDER BY day;
         CREATE MATERIALIZED VIEW daily_mv TO daily AS SELECT toDate(ts) AS day, id, count() AS n FROM sales GROUP BY day, id;`,
        );
        yield* f.exec(["migrate", "generate", "sales"]);
        yield* f.exec(["migrate", "apply"]);
        yield* reload(f.url, "sales", "America/New_York");
        yield* f.command(
          "INSERT INTO sales SELECT toDateTime('2025-01-01 00:00:00', 'UTC') + number, number % 1000 FROM numbers(259200)",
        );
        yield* reload(f.url, "sales", "UTC");
        yield* f.command("TRUNCATE TABLE daily");
        yield* f.exec(
          "backfill create job --view daily_mv --range-column id --from 0 --to 1000 --strategy range --batch-size 500".split(
            " ",
          ),
        );
        const user = yield* role(f.url, [
          `SELECT, INSERT ON ${f.database}.*`,
          `SELECT ON ${f.journal}`,
          `SELECT, INSERT, CREATE TABLE ON ${f.backfills}`,
          "CREATE DATABASE ON clickbox.*",
        ]);
        yield* f.command(`ALTER USER ${user.name} SETTINGS ${settings}`);
        const done = yield* clickboxJson(
          ["backfill", "run", "job", "--ingestion-paused", f.migrations],
          user.url,
          undefined,
          f.cwd,
        );
        expect(done.state).toBe("verified");
        expect(
          yield* f.rows(
            "SELECT day, toUInt32(count()) AS ids, toUInt32(sum(n)) AS n FROM daily GROUP BY day ORDER BY day",
          ),
        ).toEqual(
          ["2025-01-01", "2025-01-02", "2025-01-03"].map((day) => ({
            day,
            ids: 1000,
            n: 86400,
          })),
        );
      }),
    );

  // Rows from before a column was added have no value for it. They take a new
  // default without being written again, and the cache still knows the old one.
  it.effect("does not take an old answer from the condition cache", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.file(
        "schema/sales.sql",
        `CREATE TABLE sales (id UInt32) ENGINE = MergeTree ORDER BY id;
         CREATE TABLE counts (kind UInt32, n UInt64) ENGINE = MergeTree ORDER BY kind;`,
      );
      yield* f.exec(["migrate", "generate", "sales"]);
      yield* f.exec(["migrate", "apply"]);
      yield* f.command("INSERT INTO sales SELECT number FROM numbers(1000)");
      yield* f.addMigration(
        "kind",
        "ALTER TABLE sales ADD COLUMN kind UInt32 DEFAULT 1",
      );
      yield* f.exec(["migrate", "apply"]);
      const client = yield* Effect.acquireRelease(
        Effect.sync(() => createClient({ url: f.url })),
        (c) => Effect.promise(() => c.close()),
      );
      const found = Effect.promise(() =>
        client
          .query({
            query:
              "SELECT kind, count() AS n FROM sales WHERE kind >= {from:UInt64} AND kind < {to:UInt64} GROUP BY kind",
            query_params: { from: "5", to: "9" },
            format: "JSONEachRow",
          })
          .then((r) => r.json()),
      );
      expect([yield* found, yield* found]).toEqual([[], []]);
      yield* f.addMigration(
        "counts",
        `ALTER TABLE sales MODIFY COLUMN kind UInt32 DEFAULT 6;
         CREATE MATERIALIZED VIEW counts_mv TO counts AS SELECT kind, count() AS n FROM sales GROUP BY kind`,
      );
      const { confirmation } = yield* f.exec(["migrate", "plan"]);
      yield* f.exec(["migrate", "apply", "--confirm", confirmation]);
      yield* f.exec(
        "backfill create job --view counts_mv --from 5 --to 9 --batch-size 4".split(
          " ",
        ),
      );
      yield* f.exec(["backfill", "run", "job", "--ingestion-paused"]);
      expect(
        yield* f.rows("SELECT kind, toUInt32(n) AS n FROM counts"),
      ).toEqual([{ kind: 6, n: 1000 }]);
    }),
  );

  it.effect("goes on if rows arrive while it compares", () =>
    Effect.gen(function* () {
      const { job, url, command, stored } = yield* filled;
      // Rows of the job arrive after the first read and before the second.
      const arriving = Effect.runPromiseWith(yield* Effect.context<never>());
      const inserts: Promise<unknown>[] = [];
      let copying = false;
      const server = yield* proxy(url, {
        rules: [
          {
            match: (r) => {
              if (r.sql.startsWith("INSERT INTO daily ")) copying = true;
              return comparing.test(r.sql) && !copying;
            },
            fault: {
              rewrite: (sql) => {
                inserts.push(
                  arriving(
                    Effect.delay(
                      Effect.andThen(
                        command(
                          "INSERT INTO sales SELECT toDateTime('2025-01-03 12:00:00', 'UTC'), 100, 1",
                        ),
                        // The view has written it too.
                        command("TRUNCATE TABLE daily"),
                      ),
                      "300 millis",
                    ),
                  ),
                );
                const slow = sql.replace(
                  / WHERE (.*?)\) = /,
                  " WHERE $1 AND sleepEachRow(0.05) = 0) = ",
                );
                expect(slow).not.toBe(sql);
                return slow;
              },
            },
          },
        ],
      });
      expect((yield* job("run", server.url)).state).toBe("verified");
      yield* Effect.promise(() => Promise.all(inserts));
      expect(inserts).toHaveLength(1);
      expect(yield* stored).toEqual([...days, { day: "2025-01-03", n: 25 }]);
    }),
  );

  it.effect("compares again before it stops", () =>
    Effect.gen(function* () {
      const { job, url, stored } = yield* filled;
      const server = yield* proxy(url, {
        rules: [
          {
            match: comparing,
            once: true,
            fault: { rewrite: (sql) => sql.replace(") = (", ") + 1 = (") },
          },
        ],
      });
      expect((yield* job("run", server.url)).state).toBe("verified");
      expect(server.sent(comparing)).toHaveLength(3);
      expect(yield* stored).toEqual([...days, { day: "2025-01-03", n: 24 }]);
    }),
  );

  // Reports another zone from the first statement that matches on.
  const changesAt = (url: string, from: RegExp, nth = 1) =>
    Effect.gen(function* () {
      let seen = 0;
      const server = yield* proxy(url, {
        rules: [
          {
            match: (r) => {
              if (from.test(r.sql)) seen++;
              return r.sql.includes(asksZone);
            },
            fault: {
              rewrite: (sql) =>
                answers(seen >= nth ? "Asia/Tokyo" : "UTC")(sql),
            },
          },
        ],
      });
      return server;
    });

  it.effect("copies nothing if it cannot check that all rows are found", () =>
    Effect.gen(function* () {
      const { job, url, exec, stored, journaled } = yield* filled;
      const plan = exec(["backfill", "plan", "job"]);
      expect((yield* plan).readsAll).toBe("sales.ts");
      const reason = /Nothing was copied\. Could not read sales\.ts /;
      const lost = yield* proxy(url, {
        rules: [{ match: comparing, fault: "close" }],
      });
      yield* job("run", lost.url, reason);
      const limited = yield* proxy(url, {
        rules: [
          {
            match: comparing,
            fault: {
              rewrite: (sql) =>
                sql
                  .trimEnd()
                  .replace(/(\s*FORMAT \w+)?$/, ", max_rows_to_read = 1$1"),
            },
          },
        ],
      });
      yield* job(
        "run",
        limited.url,
        /Nothing was copied\. .*ClickHouse stopped it with TOO_MANY_ROWS/,
      );
      expect(yield* stored).toEqual([]);
      expect(yield* journaled).toEqual([]);
      yield* job("run", undefined, undefined, "--batches 1");
      // The same at the end, when the destination has rows.
      const after = yield* proxy(url, {
        rules: [{ match: comparing, fault: "close" }],
      });
      yield* job(
        "run",
        after.url,
        /daily already has rows of this job, but they are not verified\. Could not read sales\.ts /,
      );
      expect((yield* journaled).map((e) => e.path)).not.toContain(
        "job/verified",
      );
      expect((yield* job("resume")).state).toBe("verified");
    }),
  );

  it.effect("compares the time zone before each batch of a run", () =>
    Effect.gen(function* () {
      const { job, url, stored, journaled } = yield* filled;
      // After the first insert, during its check.
      const server = yield* changesAt(url, verifying);
      yield* job("run", server.url, changed);
      expect(yield* stored).toEqual(days.slice(0, 1));
      expect((yield* journaled).map((e) => e.path)).not.toContain(
        "job/v2/insert/1",
      );
    }),
  );

  it.effect("records an insert before it notices another time zone", () =>
    Effect.gen(function* () {
      const { job, url, stored, journaled } = yield* filled;
      const server = yield* changesAt(url, /^INSERT INTO daily /);
      yield* job("run", server.url, changed);
      expect(yield* stored).toEqual(days.slice(0, 1));
      expect(yield* journaled).toEqual([
        { path: "job/v2/insert/0", phase: "started" },
        { path: "job/v2/insert/0", phase: "succeeded" },
        { path: "job/v2/zone/UTC", phase: "accepted" },
      ]);
      expect((yield* job("run")).state).toBe("verified");
    }),
  );

  // The comparison would give a wrong reason in another time zone.
  it.effect("compares the time zone before each comparison of the rows", () =>
    Effect.gen(function* () {
      const { job, url, zone, journaled } = yield* filled;
      // The job stops after it recorded the time zone and before a batch.
      const denied = yield* proxy(url, {
        rules: [{ match: /_backfills[^]*v2\/insert\//, fault: "close" }],
      });
      expect((yield* Effect.exit(job("run", denied.url)))._tag).toBe("Failure");
      expect(yield* journaled).toEqual([
        { path: "job/v2/zone/UTC", phase: "accepted" },
      ]);
      yield* zone("Asia/Tokyo");
      const early = yield* proxy(url);
      yield* job("run", early.url, /"job: The time zone of sales\.ts was UTC/);
      expect(early.sent(comparing)).toEqual([]);
      yield* zone("UTC");
      const server = yield* changesAt(url, verifying, 3);
      yield* job("run", server.url, changed);
      expect(server.sent(comparing)).toHaveLength(1);
    }),
  );

  it.effect("compares the time zone before it reports success", () =>
    Effect.gen(function* () {
      const { job, url, journaled } = yield* filled;
      const done = Effect.map(journaled, (all) =>
        all.some((e) => e.path === "job/verified"),
      );
      // Three batches have a check each. The fourth covers the whole job.
      const server = yield* changesAt(url, verifying, 4);
      yield* job("run", server.url, changed);
      expect(yield* done).toBe(false);
      // The zone is unknown if the last comparison gets no answer.
      let checks = 0;
      const lost = yield* proxy(url, {
        rules: [
          {
            match: (r) => {
              if (verifying.test(r.sql)) checks++;
              return checks > 0 && r.sql.includes(asksZone);
            },
            fault: "close",
          },
        ],
      });
      expect((yield* Effect.exit(job("run", lost.url)))._tag).toBe("Failure");
      expect(checks).toBe(1);
      expect(yield* done).toBe(false);
      expect((yield* job("run")).state).toBe("verified");
    }),
  );

  it.effect("compares the time zone before it verifies a job again", () =>
    Effect.gen(function* () {
      const { job, url, zone, addMigration, exec, journaled } = yield* filled;
      yield* job("run");
      yield* addMigration("note", "ALTER TABLE sales ADD COLUMN note UInt8");
      yield* exec(["migrate", "apply"]);
      yield* zone("Asia/Tokyo");
      yield* job("reverify", undefined, changed);
      expect(
        (yield* journaled).some((e) => e.path.includes("/reverified/")),
      ).toBe(false);
      yield* zone("UTC");
      const lost = yield* proxy(url, {
        rules: [{ match: comparing, fault: "close" }],
      });
      yield* job("reverify", lost.url, /Could not read sales\.ts /);
      expect((yield* job("reverify")).state).toBe("verified");
    }),
  );

  it.effect("starts no batch before the journal shows the time zone", () =>
    Effect.gen(function* () {
      const { job, url, stored, journaled } = yield* filled;
      const zone = /_backfills[^]*v2\/zone\//;
      const denied = yield* proxy(url, {
        rules: [
          {
            match: zone,
            fault: { status: 500, body: "Code: 999. DB::Exception: no" },
          },
        ],
      });
      expect((yield* Effect.exit(job("run", denied.url)))._tag).toBe("Failure");
      expect(denied.sent(/^INSERT INTO daily /)).toEqual([]);
      // The row arrives, but its answer does not.
      const lost = yield* proxy(url, {
        rules: [{ match: zone, fault: "loseResponse" }],
      });
      expect((yield* Effect.exit(job("run", lost.url)))._tag).toBe("Failure");
      expect(lost.requests.some((r) => r.outcome === "lost")).toBe(true);
      expect(yield* stored).toEqual([]);
      expect(lost.sent(/^INSERT INTO daily /)).toEqual([]);
      expect(yield* journaled).toEqual([
        { path: "job/v2/zone/UTC", phase: "accepted" },
      ]);
      expect((yield* job("run")).state).toBe("verified");
    }),
  );

  it.effect.each(["a second time zone", "no time zone"])(
    "blocks a job with %s in its journal",
    (which) =>
      Effect.gen(function* () {
        const { job, backfills, command, stored } = yield* filled;
        yield* job("run", undefined, undefined, "--batches 1");
        if (which === "no time zone")
          yield* command(
            `ALTER TABLE ${backfills} DELETE WHERE path LIKE '%/zone/%' SETTINGS mutations_sync = 1`,
          );
        else
          yield* command(
            `INSERT INTO ${backfills} SELECT * REPLACE ('job/v2/zone/Asia/Tokyo' AS path, toString(generateUUIDv4()) AS attempt) FROM ${backfills} WHERE path LIKE '%/zone/%'`,
          );
        yield* job("resume", undefined, /does not show one time zone/);
        expect(yield* stored).toEqual(days.slice(0, 1));
      }),
  );

  it.effect.each([
    ["DateTime('UTC')", "toDate(ts)"],
    ["DateTime", "toDate(ts, 'UTC')"],
  ] as const)("does not depend on the server for %s by %s", ([column, key]) =>
    Effect.gen(function* () {
      const { job, url, command, journaled } = yield* project({
        ...plain,
        column,
        key,
      });
      yield* command(rows);
      yield* command("TRUNCATE TABLE daily");
      const server = yield* proxy(url);
      yield* job("run", server.url);
      expect(server.sent(/timeZoneOf/)).toEqual([]);
      expect(yield* journaled).toEqual([
        ...[0, 1, 2].map((n) => ({
          path: "job/v2/check/" + n,
          phase: "verified",
        })),
        ...[0, 1, 2].flatMap((n) =>
          ["started", "succeeded"].map((phase) => ({
            path: "job/v2/insert/" + n,
            phase,
          })),
        ),
        { path: "job/verified", phase: "verified" },
      ]);
    }),
  );

  // The session that creates a table decides, until the table is loaded again.
  it.effect("takes the time zone of the session that created the table", () =>
    Effect.gen(function* () {
      const { url, command, rows } = yield* fixture;
      const creator = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createClient({
            url,
            clickhouse_settings: { session_timezone: "Asia/Tokyo" },
          }),
        ),
        (c) => Effect.promise(() => c.close()),
      );
      yield* Effect.promise(() =>
        creator.command({
          query:
            "CREATE TABLE src (ts DateTime) ENGINE = MergeTree ORDER BY ts",
        }),
      );
      yield* command(
        "CREATE TABLE days (day Date) ENGINE = MergeTree ORDER BY day",
      );
      yield* command(
        "CREATE MATERIALIZED VIEW mv TO days AS SELECT toDate(ts) AS day FROM src GROUP BY day",
      );
      const insert = command(
        "INSERT INTO src SELECT toDateTime('2025-01-01 20:00:00', 'UTC')",
      );
      const read = Effect.all([
        rows(`SELECT ${asksZone} AS zone FROM src WHERE 0`),
        rows("SELECT DISTINCT toDate(ts) AS day FROM src"),
        rows("SELECT day FROM days ORDER BY day"),
      ]);
      yield* insert;
      expect(yield* read).toEqual([
        [{ zone: "Asia/Tokyo" }],
        [{ day: "2025-01-02" }],
        [{ day: "2025-01-02" }],
      ]);
      // A view and a job that start now agree on another day than before.
      yield* reload(url, "src", "UTC");
      yield* insert;
      expect(yield* read).toEqual([
        [{ zone: "UTC" }],
        [{ day: "2025-01-01" }],
        [{ day: "2025-01-01" }, { day: "2025-01-02" }],
      ]);
    }),
  );

  it.effect("splits by the time or by its day, as --range-column says", () =>
    Effect.gen(function* () {
      const { file, exec } = yield* fixture;
      yield* file(
        "schema/sales.sql",
        `CREATE TABLE sales (ts DateTime) ENGINE = MergeTree ORDER BY ts;
         CREATE TABLE both (ts DateTime, day Date, n UInt64) ENGINE = MergeTree ORDER BY ts;
         CREATE MATERIALIZED VIEW both_mv TO both AS SELECT ts, toDate(ts) AS day, count() AS n FROM sales GROUP BY ts, day;`,
      );
      yield* exec(["migrate", "generate", "sales"]);
      yield* exec(["migrate", "apply"]);
      const create = (name: string, time: string, more: string) =>
        `backfill create ${name} --view both_mv --from 2025-01-01${time} --to 2025-01-03${time} --strategy range --batch-size 1 ${more}`
          .trim()
          .split(" ");
      yield* exec(create("neither", "", ""), /--range-column ts or day/);
      const byDay = yield* exec(create("days", "", "--range-column day"));
      expect(byDay.sql).toContain("toDate(ts) >= {from:Date}");
      const byTime = yield* exec(
        create("times", "T00:00:00Z", "--range-column ts --unit day"),
      );
      expect(byTime.sql).toContain("ts >= toDateTime({from:UInt32}, 'UTC')");
    }),
  );

  // A column without a time zone must follow the server, whoever inserts. If
  // the session decided, a view and a job could disagree about a day.
  it.effect.skipIf(!createUsers)(
    "reads toDate of a DateTime in the same time zone for every later session",
    () =>
      Effect.gen(function* () {
        const { url, name, client: admin } = yield* database;
        const user = userName();
        // 23:30 and 00:30 around midnight on the server. In the user's zone,
        // both are on the same day.
        const [{ zone, before, after }] = (yield* Effect.promise(() =>
          admin
            .query({
              query: `SELECT serverTimeZone() AS zone,
                toUnixTimestamp(toDateTime('2025-03-03 23:30:00', serverTimeZone())) AS before,
                toUnixTimestamp(toDateTime('2025-03-04 00:30:00', serverTimeZone())) AS after`,
              format: "JSONEachRow",
            })
            .then((r) => r.json()),
        )) as [{ zone: string; before: number; after: number }];
        const other = zone === "Asia/Tokyo" ? "America/New_York" : "Asia/Tokyo";
        const run = (query: string) =>
          Effect.tryPromise(() => admin.command({ query }));
        yield* Effect.acquireRelease(
          run(
            `CREATE USER ${user} IDENTIFIED BY 'clickbox' SETTINGS session_timezone = '${other}'`,
          ),
          () => Effect.orDie(run(`DROP USER IF EXISTS ${user}`)),
        );
        yield* run(`GRANT SELECT, INSERT ON ${name}.* TO ${user}`);
        const target = new URL(url);
        target.username = user;
        target.password = "clickbox";
        const session = yield* Effect.acquireRelease(
          Effect.sync(() => createClient({ url: target.href })),
          (c) => Effect.promise(() => c.close()),
        );
        const query = (
          sql: string,
          query_params: Record<string, string> = {},
          enable_analyzer: 0 | 1 = 1,
        ) =>
          Effect.promise(() =>
            session
              .query({
                query: sql,
                query_params,
                format: "JSONEachRow",
                clickhouse_settings: { enable_analyzer },
              })
              .then((r) => r.json()),
          );
        // The user's setting is in force.
        expect(yield* query("SELECT timezone() AS zone")).toEqual([
          { zone: other },
        ]);
        yield* run(
          "CREATE TABLE src (ts DateTime, id UInt32) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY ts",
        );
        for (const table of ["viewed", "copied"])
          yield* run(
            `CREATE TABLE ${table} (day Date, n UInt64) ENGINE = SummingMergeTree ORDER BY day`,
          );
        yield* run(
          "CREATE MATERIALIZED VIEW mv TO viewed AS SELECT toDate(ts) AS day, count() AS n FROM src GROUP BY day",
        );
        const rows = [before, after];
        yield* Effect.promise(() =>
          session.command({
            query: `INSERT INTO src SELECT toDateTime(arrayJoin([${rows.join(", ")}])), 1`,
          }),
        );
        for (const async_insert of [0, 1] as const)
          yield* Effect.promise(() =>
            session.insert({
              table: "src",
              values: rows.map((ts) => ({ ts, id: 2 })),
              format: "JSONEachRow",
              clickhouse_settings: { async_insert, wait_for_async_insert: 1 },
            }),
          );
        const days = [
          { day: "2025-03-03", n: 3 },
          { day: "2025-03-04", n: 3 },
        ];
        const stored = (table: string) =>
          query(
            `SELECT day, toUInt32(sum(n)) AS n FROM ${table} GROUP BY day ORDER BY day`,
          );
        expect(yield* stored("viewed")).toEqual(days);
        const source =
          "SELECT toDate(ts), count() FROM src WHERE toDate(ts) >= {from:Date} AND toDate(ts) < {to:Date} GROUP BY toDate(ts)";
        const range = { from: "2025-03-03", to: "2025-03-04" };
        yield* Effect.promise(() =>
          session.command({
            query: `INSERT INTO copied ${source}`,
            query_params: range,
          }),
        );
        expect(yield* stored("copied")).toEqual(days.slice(0, 1));
        const copied =
          "SELECT day, sum(n) FROM copied WHERE day >= {from:Date} AND day < {to:Date} GROUP BY day";
        for (const analyzer of [0, 1] as const)
          expect(
            yield* query(
              `SELECT NOT EXISTS (${source} EXCEPT ALL ${copied}) AND NOT EXISTS (${copied} EXCEPT ALL ${source}) AS ok`,
              range,
              analyzer,
            ),
          ).toEqual([{ ok: 1 }]);
      }),
  );
});
