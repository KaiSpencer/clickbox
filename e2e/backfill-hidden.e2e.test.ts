import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { comparing, reload } from "./backfill-jobs.ts";
import { clickboxJson } from "./fixtures.ts";
import { proxy } from "./proxy.ts";
import { createUsers, fixture, role, serverTests } from "./server.ts";

// A source, a view that counts its rows by the key, and a job for the view.
const counted = Effect.fn(function* (options: {
  readonly type: string;
  readonly storage: string;
  readonly create: string;
  readonly index?: string;
}) {
  const f = yield* fixture;
  // The fixture has a table called events.
  yield* f.file(
    "schema/visits.sql",
    `CREATE TABLE visits (ts ${options.type}, id UInt32${options.index ? ", " + options.index : ""}) ENGINE = MergeTree ${options.storage};
     CREATE TABLE visit_counts (ts ${options.type}, n UInt64) ENGINE = MergeTree ORDER BY ts;
     CREATE MATERIALIZED VIEW visits_mv TO visit_counts AS SELECT ts, count() AS n FROM visits GROUP BY ts;`,
  );
  yield* f.exec(["migrate", "generate", "visits"]);
  yield* f.exec(["migrate", "apply"]);
  const created = yield* f.exec(
    `backfill create job --view visits_mv ${options.create}`.split(" "),
  );
  const job = (
    action: string,
    url = f.url,
    failure?: RegExp | readonly RegExp[],
    more = "",
  ) =>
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
  // A server for a CLI that does not compare, as in released versions.
  const released = yield* proxy(f.url, {
    rules: [
      {
        match: comparing,
        fault: {
          rewrite: (sql) =>
            sql.replace(
              /^SELECT .*? AS ok SETTINGS/s,
              "SELECT 1 AS ok SETTINGS",
            ),
        },
      },
    ],
  });
  const copied = Effect.map(
    f.rows("SELECT toUInt32(sum(n)) AS n FROM visit_counts"),
    ([row]) => (row as { n: number }).n,
  );
  // Where the job stands, and the rows that its batches wrote.
  const state = Effect.gen(function* () {
    const { completed, total, state } = yield* clickboxJson(
      ["backfill", "status", "job", f.migrations],
      f.url,
      undefined,
      f.cwd,
    );
    return { completed, total, state, copied: yield* copied };
  });
  return { ...f, created, job, released: released.url, copied, state };
});

const january =
  "--from 2025-01-01T00:00:00Z --to 2025-01-31T00:00:00Z --strategy range --unit day --batch-size 15";
// 1,000 rows at 01:00 UTC on 1 January, which is still December in New York,
// and 1,000 rows in the second batch.
const visits = [
  "INSERT INTO visits SELECT toDateTime('2025-01-01 01:00:00', 'UTC'), number FROM numbers(1000)",
  "INSERT INTO visits SELECT toDateTime('2025-01-20 12:00:00', 'UTC'), number FROM numbers(1000)",
];
// Rows from a server in New York that now runs in UTC.
const moved = Effect.fn(function* (
  storage: string,
  type = "DateTime",
  create = january,
) {
  const f = yield* counted({ type, storage, create });
  yield* reload(f.url, "visits", "America/New_York");
  for (const insert of visits) yield* f.command(insert);
  yield* f.command("TRUNCATE TABLE visit_counts");
  yield* reload(f.url, "visits", "UTC");
  return f;
});
const skips =
  /visit_counts already has rows of this job, but they are not verified\. ClickHouse skips some rows of visits when it filters by ts\. These rows were stored under another time zone\. Copy visits for the backfill as described in \S+#copy-the-source, and use a new destination/;

serverTests("Rows that ClickHouse skips", (it) => {
  const time = "2025-01-01 01:00:00";
  const old = "toDateTime(k)";
  const integers = "--from 1735689600 --to 1735776000 --batch-size 86400";
  const days =
    "--from 2025-01-01 --to 2025-01-02 --strategy range --batch-size 1";
  const times =
    "--from 2025-01-01T00:00:00Z --to 2025-01-02T00:00:00Z --strategy range --unit day --batch-size 1";
  const sources = [
    ["DateTime", times, "PARTITION BY toYYYYMM(k) ORDER BY id", true],
    ["DateTime", times, "PARTITION BY toDate(k) ORDER BY id", true],
    ["DateTime", times, "ORDER BY toDate(k)", true],
    ["DateTime", times, "ORDER BY id", true, "toDate(k)"],
    ["DateTime", times, "PARTITION BY tuple(k) ORDER BY k", false],
    ["DateTime", times, "ORDER BY id", false, "k"],
    ["DateTime('UTC')", times, "PARTITION BY toYYYYMM(k) ORDER BY k", false],
    // The first format of a job, and the second.
    ["UInt32", integers, `PARTITION BY toYYYYMM(${old}) ORDER BY id`, true],
    [
      "UInt32",
      integers + " --strategy range",
      `PARTITION BY toDate(${old}) ORDER BY id`,
      true,
    ],
    ["UInt32", integers, "ORDER BY k", false],
    ["UInt32", integers, "PARTITION BY intDiv(k, 100000) ORDER BY k", false],
    ["Date", days, "PARTITION BY toYYYYMM(k) ORDER BY k", false],
    ["Date", days, "ORDER BY toDateTime(k)", false],
  ] as const;
  it.effect(
    "stops before it copies for every type of range, and only if rows are skipped",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.file(
          "schema/sources.sql",
          sources
            .map(
              ([type, , storage, , index], i) =>
                `CREATE TABLE s${i} (k ${type}, id UInt32${index ? `, INDEX x ${index} TYPE minmax GRANULARITY 1` : ""}) ENGINE = MergeTree ${storage};
                 CREATE TABLE d${i} (k ${type}, n UInt64) ENGINE = MergeTree ORDER BY k;
                 CREATE MATERIALIZED VIEW v${i} TO d${i} AS SELECT k, count() AS n FROM s${i} GROUP BY k;`,
            )
            .join("\n"),
        );
        yield* f.exec(["migrate", "generate", "sources"]);
        yield* f.exec(["migrate", "apply"]);
        // A table that is detached for a moment is schema drift for any job, so
        // no job runs before all of them are ready.
        yield* Effect.forEach(
          sources,
          ([type], i) =>
            Effect.gen(function* () {
              yield* reload(f.url, "s" + i, "America/New_York");
              const value =
                type === "Date"
                  ? "toDate('2025-01-01')"
                  : type === "UInt32"
                    ? `toUnixTimestamp('${time}', 'UTC')`
                    : `toDateTime('${time}', 'UTC')`;
              yield* f.command(
                `INSERT INTO s${i} SELECT ${value}, number FROM numbers(1000)`,
              );
              yield* f.command("TRUNCATE TABLE d" + i);
              yield* reload(f.url, "s" + i, "UTC");
            }),
          { concurrency: 3 },
        );
        const results = yield* Effect.forEach(
          sources,
          ([, range], i) =>
            Effect.gen(function* () {
              yield* f.exec(
                `backfill create j${i} --view v${i} ${range}`.split(" "),
              );
              const plan = yield* f.exec(["backfill", "plan", "j" + i]);
              expect(plan.readsAll).toBe(`s${i}.k`);
              const exit = yield* Effect.exit(
                f.exec(["backfill", "run", "j" + i, "--ingestion-paused"]),
              );
              const [row] = (yield* f.rows(
                `SELECT toUInt32(sum(n)) AS n FROM d${i}`,
              )) as [{ n: number }];
              if (exit._tag === "Success") return row.n;
              return /Nothing was copied\. ClickHouse skips some rows of s\d+ when it filters by k\./.test(
                String(exit.cause),
              )
                ? "stopped with " + row.n
                : String(exit.cause);
            }),
          { concurrency: 3 },
        );
        expect(results).toEqual(
          sources.map(([, , , hidden]) => (hidden ? "stopped with 0" : 1000)),
        );
      }),
    120_000,
  );

  it.effect.each([
    ["DateTime", "toYYYYMM(ts)", january],
    [
      "UInt32",
      "toYYYYMM(toDateTime(ts))",
      "--from 1735689600 --to 1738281600 --batch-size 1296000",
    ],
  ] as const)(
    "checks a job by %s that a released version started",
    ([type, month, create]) =>
      Effect.gen(function* () {
        const { job, released, copied, rows, backfills } = yield* moved(
          `PARTITION BY ${month} ORDER BY id`,
          type,
          create,
        );
        yield* job("run", released, undefined, "--batches 1");
        yield* job("resume", undefined, skips);
        expect(yield* copied).toBe(1000);
        expect(
          yield* rows(
            `SELECT path FROM ${backfills} WHERE path LIKE '%verified%' OR path LIKE '%zone%'`,
          ),
        ).toEqual([]);
      }),
  );

  it.effect(
    "copies the source and fills a new destination, as in the docs",
    () =>
      Effect.gen(function* () {
        const f = yield* moved("PARTITION BY toYYYYMM(ts) ORDER BY id");
        yield* f.job("run", f.released, undefined, "--batches 1");
        yield* f.job("resume", undefined, skips);
        yield* f.addMigration(
          "again",
          `CREATE TABLE visits_copy (ts DateTime, id UInt32) ENGINE = MergeTree ORDER BY id;
         CREATE TABLE counts_new (ts DateTime, n UInt64) ENGINE = MergeTree ORDER BY ts;
         CREATE MATERIALIZED VIEW new_mv TO counts_new AS SELECT ts, count() AS n FROM visits GROUP BY ts`,
        );
        yield* f.exec(["migrate", "apply"]);
        const docs = yield* Effect.promise(() =>
          readFile(new URL("../docs/backfills.md", import.meta.url), "utf8"),
        );
        const [copy, check] = [
          .../### Copy the source\n[^]*?\n### /
            .exec(docs)![0]
            .matchAll(/```sql\n([^]*?)```/g),
        ].map(([, sql]) => sql!.replaceAll("events", "visits"));
        const same = Effect.map(f.rows(check!), ([row]) =>
          Boolean((row as { ok: unknown }).ok),
        );
        expect(yield* same).toBe(false);
        // A limit of the profile must not cut the copy or its check short.
        const short = new URL(f.url);
        short.search =
          "?clickhouse_setting_max_rows_to_read=1&clickhouse_setting_read_overflow_mode=break";
        const cut = createClient({ url: short });
        for (const query of [copy!, check!])
          expect(
            yield* Effect.promise(() =>
              cut.command({ query }).then(
                () => "finished",
                (error: { type?: string }) => error.type,
              ),
            ),
          ).toBe("TOO_MANY_ROWS");
        yield* Effect.promise(() => cut.close());
        yield* f.command("TRUNCATE TABLE visits_copy");
        yield* f.command(copy!);
        expect(yield* same).toBe(true);
        const dir = f.dir + "/backfills/";
        yield* f.fs.makeDirectory(dir + "again");
        for (const file of ["backfill.json", "backfill.sql", "verify.sql"]) {
          const text = (yield* f.fs.readFileString(dir + "job/" + file))
            .replaceAll("visit_counts", "counts_new")
            .replaceAll(/\bvisits\b/g, "visits_copy");
          const { checked: _, ...spec } =
            file === "backfill.json" ? JSON.parse(text) : {};
          yield* f.file(
            "backfills/again/" + file,
            file === "backfill.json" ? JSON.stringify(spec) : text,
          );
        }
        const run = clickboxJson(
          ["backfill", "run", "again", "--ingestion-paused", f.migrations],
          f.url,
          undefined,
          f.cwd,
        );
        expect((yield* run).state).toBe("verified");
        // New rows reach both tables.
        yield* f.command(visits[1]!);
        expect(
          yield* f.rows("SELECT toUInt32(sum(n)) AS n FROM counts_new"),
        ).toEqual([{ n: 3000 }]);
        expect(yield* f.copied).toBe(2000);
      }),
  );

  it.effect("finds skipped rows when it verifies a finished job again", () =>
    Effect.gen(function* () {
      const { job, released, addMigration, exec, url } = yield* moved(
        "PARTITION BY toYYYYMM(ts) ORDER BY id",
      );
      expect((yield* job("run", released)).state).toBe("verified");
      yield* addMigration("note", "ALTER TABLE visits ADD COLUMN note UInt8");
      yield* exec(["migrate", "apply"]);
      const lost = yield* proxy(url, {
        rules: [{ match: comparing, fault: "close" }],
      });
      yield* job("reverify", lost.url, /It was only a read.*Then reverify\./);
      const unknown = yield* proxy(url, {
        rules: [{ match: /use_skip_indexes = 0/, fault: "close" }],
      });
      yield* job("reverify", unknown.url, [
        /See \S+backfills#if-clickhouse-skips-rows for/,
        /Do not empty visit_counts, because it can have newer rows/,
      ]);
      yield* job("reverify", undefined, [
        /visit_counts was not changed\. ClickHouse skips some rows of visits when it filters by ts\. These rows were stored under another time zone\. Do not empty visit_counts, because it can have newer rows\. .*backfills#check-a-job/,
      ]);
    }),
  );

  // The first format of a job, and the second.
  const formats = [
    ["UInt32", "--from 1735689600 --to 1738281600 --batch-size 1296000"],
    ["DateTime", january],
  ] as const;
  const copies =
    /visit_counts already has rows of this job, but they are not verified\. Could not read visits\.ts /;
  const resumes =
    /Then resume\. The job continues where it stopped and copies no batch twice\./;
  const nothing = /Nothing was copied\. Could not read visits\.ts /;
  const fresh = Effect.fn(function* (
    type: string,
    create: string,
    rows: number,
  ) {
    const f = yield* counted({
      type,
      storage: "PARTITION BY intDiv(toUInt32(ts), 1296000) ORDER BY ts",
      create,
    });
    for (const insert of visits)
      yield* f.command(insert.replace("numbers(1000)", `numbers(${rows})`));
    // Other rows, which only a read of the whole table meets.
    yield* f.command(
      `INSERT INTO visits SELECT toDateTime('2025-06-01 00:00:00', 'UTC'), number FROM numbers(${rows * 4})`,
    );
    yield* f.command("TRUNCATE TABLE visit_counts");
    return f;
  });

  it.effect.each(formats)(
    "continues a job by %s after the comparison got no answer",
    ([type, create]) =>
      Effect.gen(function* () {
        const { job, url, state } = yield* fresh(type, create, 1000);
        const lost = /It was only a read, so it can run again\./;
        const faults = [
          { fault: "close", query: "" },
          // The CLI gives up while ClickHouse still works.
          {
            fault: { holdRequest: () => new Promise<never>(() => {}) },
            query: "?request_timeout=3000",
          },
        ] as const;
        const broken = yield* Effect.forEach(faults, ({ fault, query }) =>
          Effect.map(
            proxy(url, { rules: [{ match: comparing, fault }] }),
            (server) => {
              const target = new URL(server.url);
              target.search = query;
              return target.href;
            },
          ),
        );
        for (const server of broken)
          yield* job("run", server, [
            nothing,
            lost,
            /Then run the same command again\./,
          ]);
        expect(yield* state).toMatchObject({ completed: 0, copied: 0 });
        yield* job("run", undefined, undefined, "--batches 1");
        expect(yield* state).toMatchObject({ completed: 1, copied: 1000 });
        for (const server of broken) {
          yield* job("resume", server, [copies, lost, resumes]);
          expect(yield* state).toEqual({
            completed: 2,
            total: 2,
            state: "paused",
            copied: 2000,
          });
        }
        expect((yield* job("resume")).state).toBe("verified");
        expect(yield* state).toMatchObject({ state: "verified", copied: 2000 });
      }),
  );

  it.effect.skipIf(!createUsers)(
    "names the limit that stopped the comparison and continues once it is raised",
    () =>
      Effect.forEach(
        formats,
        ([type, create]) =>
          Effect.gen(function* () {
            const f = yield* fresh(type, create, 200_000);
            const user = yield* role(f.url, [
              `SELECT, INSERT ON ${f.database}.*`,
              `SELECT ON ${f.journal}`,
              `SELECT, INSERT, CREATE TABLE ON ${f.backfills}`,
              "CREATE DATABASE ON clickbox.*",
            ]);
            // Enough for a batch and its check, but not for the whole table.
            yield* f.command(
              `ALTER USER ${user.name} SETTINGS max_rows_to_read = 900000`,
            );
            const raised = new URL(user.url);
            raised.search = "?clickhouse_setting_max_rows_to_read=0";
            const limit =
              /TOO_MANY_ROWS, because of the setting max_rows_to_read\. It found nothing wrong, but it did not finish\. Raise the limit in the settings profile, for your ClickHouse user or in the connection URL with clickhouse_setting_max_rows_to_read\./;
            yield* f.job("run", user.url, [nothing, limit]);
            expect(yield* f.state).toMatchObject({ completed: 0, copied: 0 });
            yield* f.job("run", raised.href, undefined, "--batches 1");
            yield* f.job("resume", user.url, [copies, limit, resumes]);
            expect(yield* f.state).toEqual({
              completed: 2,
              total: 2,
              state: "paused",
              copied: 400_000,
            });
            expect((yield* f.job("resume", raised.href)).state).toBe(
              "verified",
            );
            expect(yield* f.copied).toBe(400_000);
          }),
        { discard: true },
      ),
  );

  it.effect("finds them with the query from the docs, also after a merge", () =>
    Effect.gen(function* () {
      const docs = yield* Effect.promise(() =>
        readFile(new URL("../docs/backfills.md", import.meta.url), "utf8"),
      );
      const published =
        /### Check a job from version 0\.8\.0 or earlier[^]*?```sql\n([^]*?)```/
          .exec(docs)![1]!
          .replace("FROM events", "FROM visits")
          .replace("FROM event_counts", "FROM visit_counts");
      const f = yield* moved("ORDER BY toDate(ts)");
      const differences = Effect.map(f.rows(published), (all) =>
        all.map((r) => {
          const row = r as Record<string, unknown>;
          return [Number(row.in_source), Number(row.in_destination)];
        }),
      );
      const counts = f.rows(
        "SELECT toUInt32(count(id)) AS n FROM visits WHERE ts >= toDateTime('2025-01-01 00:00:00', 'UTC') AND ts < toDateTime('2025-02-01 00:00:00', 'UTC')",
      );
      expect((yield* f.job("run", f.released)).state).toBe("verified");
      expect(yield* f.copied).toBe(1000);
      expect(yield* counts).toEqual([{ n: 1000 }]);
      expect(yield* differences).toEqual([[1000, 0]]);
      // A merge writes the days again, and the source looks complete.
      yield* f.command("OPTIMIZE TABLE visits FINAL");
      expect(yield* counts).toEqual([{ n: 2000 }]);
      expect(yield* differences).toEqual([[1000, 0]]);
      yield* reload(f.url, "visits", "America/New_York");
      expect(yield* differences).toEqual([[1000, 0]]);
      // It also finds them while ClickHouse still skips rows.
      yield* f.command("TRUNCATE TABLE visits");
      for (const insert of visits) yield* f.command(insert);
      yield* reload(f.url, "visits", "UTC");
      expect(yield* counts).toEqual([{ n: 1000 }]);
      yield* f.command("TRUNCATE TABLE visit_counts");
      // Missing groups also show if their sum is 0.
      expect(
        yield* f.rows(
          published.replace("countIf(", "sumIf(toInt32(id % 2) * 2 - 1, "),
        ),
      ).toMatchObject([
        { in_source: 0, in_destination: 0 },
        { in_source: 0, in_destination: 0 },
      ]);
      // One of two groups is there.
      yield* f.command(
        "INSERT INTO visit_counts SELECT ts, count() FROM visits WHERE ts >= toDateTime('2025-01-10 00:00:00', 'UTC') GROUP BY ts",
      );
      expect(yield* differences).toEqual([[1000, 0]]);
      // The job left this row out on purpose.
      yield* f.command("DETACH TABLE visits_mv");
      yield* f.command(
        "INSERT INTO visits SELECT toDateTime('2024-11-01 00:00:00', 'UTC'), 1",
      );
      // A limit of the profile must not cut the answer short.
      const short = new URL(f.url);
      short.search =
        "?clickhouse_setting_max_rows_to_read=1&clickhouse_setting_read_overflow_mode=break";
      const cut = createClient({ url: short });
      expect(
        yield* Effect.promise(() =>
          cut.command({ query: published }).then(
            () => "finished",
            (error: { type?: string }) => error.type,
          ),
        ),
      ).toBe("TOO_MANY_ROWS");
      yield* Effect.promise(() => cut.close());
      // Nothing is missing now, but the second group is there twice.
      yield* f.command(
        "INSERT INTO visit_counts SELECT ts, count() FROM visits GROUP BY ts",
      );
      expect(yield* differences).toEqual([[1000, 2000]]);
      yield* f.command("TRUNCATE TABLE visit_counts");
      yield* f.command(
        "INSERT INTO visit_counts SELECT ts, count() FROM visits GROUP BY ts",
      );
      expect(yield* differences).toEqual([]);
    }),
  );

  it("the docs have every safe setting in their statements", async () => {
    const read = (path: string) =>
      readFile(new URL("../" + path, import.meta.url), "utf8");
    const code = await read("packages/migrations/src/backfill.ts");
    const names = [
      .../const safeSettings[^{]*\{([^]*?)\n\};/
        .exec(code)![1]!
        .matchAll(/^ {2}(\w+):/gm),
    ].map(([, name]) => name!);
    expect(names.length).toBeGreaterThan(25);
    const statements = [
      ...(await read("docs/backfills.md")).matchAll(/\bSETTINGS\n([^]*?)```/g),
    ];
    expect(statements).toHaveLength(3);
    for (const [, settings] of statements)
      expect(names.filter((name) => !settings!.includes(name + " = "))).toEqual(
        [],
      );
  });

  // The check of a batch or of the whole job.
  const verifying = /^SELECT NOT EXISTS \(/;
  it.effect("compares the rows that the final check compares", () =>
    Effect.gen(function* () {
      const { job, url } = yield* fresh("DateTime", january, 1000);
      const server = yield* proxy(url);
      expect((yield* job("run", server.url)).state).toBe("verified");
      const final = server.sent(verifying).at(-1)!;
      const filter = /FROM visits\s+WHERE (.*?)\s+GROUP BY/s.exec(
        final.sql,
      )![1]!;
      const compared = server.sent(comparing);
      expect(compared).toHaveLength(2);
      for (const { sql, params } of compared) {
        // The same, with the column in quotes.
        const quoted = filter.replaceAll(/\bts\b/g, "`ts`");
        expect(sql).toContain(`FROM visits WHERE ${quoted})`);
        expect(sql.split(quoted)).toHaveLength(4);
        for (const bound of ["param_from", "param_to"])
          expect(params.get(bound)).toBe(final.params.get(bound));
      }
    }),
  );

  it.effect("goes on if rows arrive while it compares", () =>
    Effect.gen(function* () {
      const { job, url, command, copied } = yield* fresh(
        "DateTime",
        january,
        1000,
      );
      // Rows of the job arrive after the first read and before the second.
      const arriving = Effect.runPromiseWith(yield* Effect.context<never>());
      const inserts: Promise<unknown>[] = [];
      const server = yield* proxy(url, {
        rules: [
          {
            match: comparing,
            once: true,
            fault: {
              rewrite: (sql) => {
                inserts.push(
                  arriving(
                    Effect.delay(
                      Effect.andThen(
                        command(
                          "INSERT INTO visits SELECT toDateTime('2025-01-20 12:00:00', 'UTC'), number FROM numbers(100)",
                        ),
                        // The view has written it too.
                        command("TRUNCATE TABLE visit_counts"),
                      ),
                      "300 millis",
                    ),
                  ),
                );
                const slow = sql.replace(
                  / WHERE (.*?)\) = /,
                  " WHERE $1 AND sleepEachRow(0.0005) = 0) = ",
                );
                expect(slow).not.toBe(sql);
                // Only shared storage needs it, so no answer here shows it.
                expect(sql).toMatch(
                  /enable_shared_storage_snapshot_in_query = 1/,
                );
                return slow;
              },
            },
          },
        ],
      });
      expect((yield* job("run", server.url)).state).toBe("verified");
      yield* Effect.promise(() => Promise.all(inserts));
      expect(inserts).toHaveLength(1);
      // The first comparison did not have to run again.
      expect(server.sent(comparing)).toHaveLength(2);
      expect(yield* copied).toBe(2100);
    }),
  );

  const month = (column: string) =>
    `PARTITION BY toYYYYMM(toDateTime(${column})) ORDER BY id`;
  const two = "k UInt32, real UInt32";
  const nested = "if(k IN (SELECT real AS k FROM visits), k, k)";
  const unsure = [
    ["another column AS k", month("real"), "real AS k"],
    ["an expression AS k", month("real"), "real + 0 AS k"],
    ["REPLACE", month("real"), "* EXCEPT (real, id) REPLACE (real AS k)"],
    ["an alias in a subquery", month("k"), nested],
    ["a second filter", month("k"), "k FROM visits PREWHERE k >= 1735689600"],
    ["DISTINCT", month("k"), "DISTINCT k"],
    ["FINAL", month("k"), "k FROM visits FINAL"],
    ["a window function", month("k"), "count() OVER (PARTITION BY k) AS n"],
    ["a dot in a name", month("`visits.k`"), "visits.k AS k"],
    [
      "WITH instead of the source",
      month("real"),
      "WITH visits(k) AS (SELECT real FROM visits) SELECT k",
    ],
  ] as const;
  it.effect.each([
    // A name that means something else without quotes.
    ["`null`, 1", "`null` UInt32", month("`null`"), "`null`", "`null`", 1],
    ["`null`, 2", "`null` UInt32", month("`null`"), "`null`", "`null`", 2],
    // Such a job could read other rows than it seems to, so it stops.
    ...unsure.flatMap(([label, storage, select]) =>
      ([1, 2] as const).map(
        (version) =>
          [
            `unsure: ${label}, ${version}`,
            label === "a dot in a name"
              ? two.replace("real", "`visits.k`")
              : two,
            storage,
            select,
            "k",
            version,
          ] as const,
      ),
    ),
  ] as const)(
    "compares the rows that the filter finds: %s",
    ([label, columns, storage, select, key, version]) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.addMigration(
          "tables",
          `CREATE TABLE visits (${columns}, id UInt32) ENGINE = MergeTree ${storage};
           CREATE TABLE copied (k UInt32) ENGINE = MergeTree ORDER BY k`,
        );
        yield* f.exec(["migrate", "apply"]);
        const fill = Effect.fn(function* (zone: string) {
          yield* f.command("TRUNCATE TABLE visits");
          yield* reload(f.url, "visits", zone);
          const value = "toUnixTimestamp('2025-01-01 01:00:00', 'UTC')";
          yield* f.command(
            `INSERT INTO visits SELECT ${columns.includes(",") ? value + ", " : ""}${value}, number FROM numbers(1000)`,
          );
          yield* reload(f.url, "visits", "UTC");
        });
        const [from, to] = [1735689600, 1735776000];
        const where = `WHERE ${key} >= {from:UInt64} AND ${key} < {to:UInt64}`;
        const dir = "backfills/job/";
        yield* f.fs.makeDirectory(f.dir + "/" + dir, { recursive: true });
        yield* f.file(
          dir + "backfill.json",
          JSON.stringify({
            source: "visits",
            destination: "copied",
            ...(version === 1
              ? { from, to }
              : {
                  version,
                  strategy: "range",
                  range: {
                    type: "UInt64",
                    column: key.replaceAll("`", ""),
                    from,
                    to,
                  },
                }),
            batchSize: 43200,
          }),
        );
        const write = Effect.fn(function* (select: string) {
          const query = `${select.startsWith("WITH") ? "" : "SELECT "}${select}${select.includes(" FROM visits ") ? "" : " FROM visits"} ${where}`;
          yield* f.file(dir + "backfill.sql", "INSERT INTO copied " + query);
          yield* f.file(
            dir + "verify.sql",
            `SELECT (SELECT count() FROM copied WHERE k >= {from:UInt64} AND k < {to:UInt64}) = (SELECT count() FROM (${query})) AS ok`,
          );
        });
        yield* write(select);
        const cli = (action: string, failure?: RegExp, ...more: string[]) =>
          clickboxJson(
            ["backfill", action, "job", ...more, f.migrations],
            f.url,
            failure,
            f.cwd,
          );
        const run = (failure?: RegExp) =>
          cli("run", failure, "--ingestion-paused");
        const copied = Effect.map(
          f.rows("SELECT toUInt32(count()) AS n FROM copied"),
          ([row]) => (row as { n: number }).n,
        );
        yield* fill("America/New_York");
        if (label.startsWith("unsure")) {
          const clause = ["DISTINCT", "FINAL", "a window function"].find((c) =>
            label.includes(c),
          );
          // Version 2 never accepted FINAL.
          const refused = version === 2 && clause === "FINAL";
          yield* run(
            refused
              ? /FROM can't have FINAL, a join or ARRAY JOIN/
              : clause
                ? new RegExp(
                    `Nothing was copied\\. The query of this job uses ${clause}\\.`,
                  )
                : /Nothing was copied\. The WHERE of this job reads k, but something else in its query can change which rows that finds/,
          );
          if (refused) return;
          expect(yield* copied).toBe(0);
          // A job that an older version started copies no further batch.
          yield* fill("UTC");
          yield* write("k");
          yield* cli("run", undefined, "--ingestion-paused", "--batches", "1");
          yield* write(select);
          yield* cli("pause");
          yield* f.command(
            `ALTER TABLE ${f.backfills} UPDATE digest = (SELECT any(digest) FROM ${f.backfills} WHERE path = 'job.pause') WHERE 1 SETTINGS mutations_sync = 2`,
          );
          yield* cli(
            "resume",
            /copied already has rows of this job.*(something else in its query|The query of this job uses)/,
            "--ingestion-paused",
          );
          expect(yield* cli("status")).toMatchObject({ completed: 1 });
          return;
        }
        yield* run(/Nothing was copied\. ClickHouse skips some rows of visits/);
        expect(yield* copied).toBe(0);
        yield* fill("UTC");
        expect((yield* run()).state).toBe("verified");
        expect(yield* copied).toBe(1000);
      }),
  );

  // Two versions of 1,000 rows, in two partitions after a new time zone.
  const versions = Effect.fn(function* (view = "") {
    const f = yield* fixture;
    yield* f.addMigration(
      "tables",
      `CREATE TABLE visits (id UInt32, name Nullable(String), amount UInt32, version UInt32) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(toDateTime(id)) ORDER BY id;
       CREATE TABLE copied (id UInt32, ${view ? "n UInt64" : "name Nullable(String), amount UInt32, version UInt32"}) ENGINE = MergeTree ORDER BY id${view && ";" + view}`,
    );
    yield* f.exec(["migrate", "apply"]);
    for (const [version, name, zone] of [
      [1, "'old'", "America/New_York"],
      [2, "NULL", "UTC"],
    ] as const) {
      yield* reload(f.url, "visits", zone);
      yield* f.command(
        `INSERT INTO visits SELECT toUnixTimestamp('2025-01-01 01:00:00', 'UTC') + number, ${name}, ${version} * 10, ${version} FROM numbers(1000)`,
      );
    }
    yield* f.command("TRUNCATE TABLE copied");
    const run = (url = f.url, failure?: RegExp, action = "run", more = "") =>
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
    return { ...f, run };
  });
  it.effect("copies the newest versions with the query from the docs", () =>
    Effect.gen(function* () {
      const f = yield* versions();
      const docs = yield* Effect.promise(() =>
        readFile(new URL("../docs/backfills.md", import.meta.url), "utf8"),
      );
      const insert = /### Tables that need `FINAL`[^]*?```sql\n([^]*?)```/
        .exec(docs)![1]!
        .replace("latest_events", "copied")
        .replace("FROM events", "FROM visits");
      const query = insert.slice(insert.indexOf("SELECT"));
      const write = (sql: string) => f.file("backfills/job/backfill.sql", sql);
      yield* f.fs.makeDirectory(f.dir + "/backfills/job", { recursive: true });
      yield* f.file(
        "backfills/job/backfill.json",
        JSON.stringify({
          source: "visits",
          destination: "copied",
          from: 1733000000,
          to: 1738300000,
          batchSize: 5300000,
        }),
      );
      yield* f.file(
        "backfills/job/verify.sql",
        `SELECT (SELECT count() FROM copied WHERE id >= {from:UInt64} AND id < {to:UInt64}) = (SELECT count() FROM (${query})) AS ok`,
      );
      yield* write(
        "INSERT INTO copied SELECT * FROM visits FINAL WHERE id >= {from:UInt64} AND id < {to:UInt64}",
      );
      yield* f.run(
        f.url,
        /Nothing was copied\. The query of this job uses FINAL\. A backfill can't use it/,
      );
      yield* write(insert);
      expect((yield* f.run()).state).toBe("verified");
      // Also the newest name, which is NULL.
      expect(
        yield* f.rows(
          "SELECT DISTINCT toUInt32(count() OVER ()) AS n, name, amount, version FROM copied",
        ),
      ).toEqual([{ n: 1000, name: null, amount: 20, version: 2 }]);
    }),
  );

  // A job for numbers has a version only with an option such as --concurrency.
  for (const [version, options] of [
    [undefined, ""],
    [2, " --concurrency 1"],
  ] as const)
    it.effect.skipIf(!createUsers)(
      `stops a job with version ${version} if final is on for the connection`,
      () =>
        Effect.gen(function* () {
          const f = yield* versions(
            "CREATE MATERIALIZED VIEW mv TO copied AS SELECT id, count() AS n FROM visits GROUP BY id",
          );
          yield* f.exec(
            `backfill create job --view mv --from 1735600000 --to 1735800000 --batch-size 100000${options}`.split(
              " ",
            ),
          );
          expect(
            JSON.parse(
              yield* Effect.promise(() =>
                readFile(join(f.cwd, "backfills/job/backfill.json"), "utf8"),
              ),
            ).version,
          ).toBe(version);
          const user = yield* role(f.url, [
            `SELECT, INSERT ON ${f.database}.*`,
            `SELECT ON ${f.journal}`,
            `SELECT, INSERT, CREATE TABLE ON ${f.backfills}`,
            "CREATE DATABASE ON clickbox.*",
          ]);
          yield* f.command(`ALTER USER ${user.name} SETTINGS final = 1`);
          const off = new URL(user.url);
          off.search = "?clickhouse_setting_final=0";
          const final =
            /The setting final is on .* add clickhouse_setting_final=0 to CLICKBOX_URL/;
          yield* f.run(
            user.url,
            new RegExp("Nothing was copied\\. " + final.source),
          );
          yield* f.run(off.href, undefined, "run", "--batches 1");
          yield* f.run(
            user.url,
            new RegExp("copied already has rows of this job.*" + final.source),
            "resume",
          );
          expect((yield* f.run(off.href, undefined, "resume")).state).toBe(
            "verified",
          );
          expect(
            yield* f.rows("SELECT toUInt32(sum(n)) AS n FROM copied"),
          ).toEqual([{ n: 2000 }]);
        }),
    );

  it.effect("says where to look if it cannot tell the cause", () =>
    Effect.gen(function* () {
      const { job, url, copied } = yield* moved(
        "PARTITION BY toYYYYMM(ts) ORDER BY id",
      );
      const server = yield* proxy(url, {
        rules: [{ match: /use_skip_indexes = 0/, fault: "close" }],
      });
      yield* job(
        "run",
        server.url,
        /ClickHouse skips some rows of visits when it filters by ts\. See \S+backfills#if-clickhouse-skips-rows /,
      );
      expect(yield* copied).toBe(0);
    }),
  );

  it.effect("compares again before it stops", () =>
    Effect.gen(function* () {
      const { job, url, copied } = yield* fresh("DateTime", january, 1000);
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
      expect(yield* copied).toBe(2000);
    }),
  );

  it.effect("finds an index that was built again during a pause", () =>
    Effect.gen(function* () {
      const f = yield* counted({
        type: "DateTime",
        storage: "ORDER BY id",
        create: january,
        index: "INDEX x toDate(ts) TYPE minmax GRANULARITY 1",
      });
      yield* reload(f.url, "visits", "UTC");
      yield* f.command(visits[0]!);
      yield* f.command("TRUNCATE TABLE visit_counts");
      yield* f.job("run", undefined, undefined, "--batches 1");
      // The server runs in another time zone for a while, and merges.
      yield* reload(f.url, "visits", "America/New_York");
      yield* f.command("OPTIMIZE TABLE visits FINAL");
      yield* reload(f.url, "visits", "UTC");
      yield* f.job("resume", undefined, [
        /visit_counts already has rows of this job, but they are not verified\. ClickHouse skips /,
        /An index of visits holds wrong values.*then resume\. If the final check then fails, fill a new destination/,
      ]);
      expect((yield* f.state).state).toBe("paused");
      // The first batch had found its rows, so nothing is missing.
      yield* f.command(
        "OPTIMIZE TABLE visits FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1",
      );
      expect((yield* f.job("resume")).state).toBe("verified");
      expect(yield* f.copied).toBe(1000);
    }),
  );

  // After a stopped cleanup, a new index or projection reads the files of a
  // dropped one with the same name.
  it.effect.each([
    ["index", "INDEX x ts TYPE minmax GRANULARITY 1", "INDEX x id TYPE minmax"],
    [
      "projection",
      "PROJECTION p (SELECT ts, id ORDER BY ts)",
      "PROJECTION p (SELECT ts, id ORDER BY id)",
    ],
  ] as const)(
    "does not miss rows because of old files of a dropped %s",
    ([kind, index, old]) =>
      Effect.gen(function* () {
        const { job, command, rows, copied, url } = yield* counted({
          type: "DateTime",
          storage: "ORDER BY tuple()",
          create: january,
          index,
        });
        const name = index.split(" ").slice(0, 2).join(" ");
        const alter = (sql: string) =>
          command(`ALTER TABLE visits ${sql} SETTINGS mutations_sync = 1`);
        yield* alter("DROP " + name);
        yield* alter("ADD " + old);
        for (const insert of visits)
          yield* command(insert.replace("numbers(1000)", "numbers(20000)"));
        yield* command("OPTIMIZE TABLE visits FINAL");
        yield* command("SYSTEM STOP MERGES visits");
        yield* command(
          `ALTER TABLE visits DROP ${name} SETTINGS alter_sync = 0`,
        );
        yield* command(
          "KILL MUTATION WHERE database = currentDatabase() AND table = 'visits'",
        );
        yield* command("SYSTEM START MERGES visits");
        yield* alter("ADD " + index);
        yield* reload(url, "visits", "UTC");
        yield* command("TRUNCATE TABLE visit_counts");
        // Another query already gets a wrong answer.
        const [found] = (yield* rows(
          "SELECT toUInt32(count(id)) AS n FROM visits WHERE ts >= toDateTime('2025-01-01 00:00:00', 'UTC') AND ts < toDateTime('2025-01-16 00:00:00', 'UTC')",
        )) as [{ n: number }];
        expect(found.n).toBeLessThan(20_000);
        if (kind === "index") {
          const stopped = yield* Effect.exit(job("run"));
          expect(String(stopped)).toMatch(
            /Nothing was copied\. ClickHouse skips some rows of visits when it filters by ts\. An index of visits holds wrong values: either it still has the files of a dropped index.*recovery#a-stopped-cleanup, then run the same command again\./,
          );
          expect(String(stopped)).not.toMatch(/into a new table/);
          expect(yield* copied).toBe(0);
          // The repair from the docs.
          yield* command(
            "OPTIMIZE TABLE visits FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1",
          );
          expect((yield* job("run")).state).toBe("verified");
          expect(yield* copied).toBe(40_000);
        } else {
          expect((yield* job("run")).state).toBe("verified");
          expect(yield* copied).toBe(40_000);
        }
      }),
  );

  // A handwritten job can group by a day and split its batches by another key.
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
        const where = "WHERE id >= {from:UInt64} AND id < {to:UInt64}";
        const query = `SELECT toDate(ts) AS day, id, count() AS n FROM sales ${where} GROUP BY day, id`;
        const check = `SELECT day, id, sum(n) FROM daily ${where} GROUP BY day, id`;
        yield* f.fs.makeDirectory(f.dir + "/backfills/job", {
          recursive: true,
        });
        yield* f.file(
          "backfills/job/backfill.json",
          JSON.stringify({
            version: 2,
            source: "sales",
            destination: "daily",
            strategy: "range",
            range: { type: "UInt64", column: "id", from: 0, to: 1000 },
            batchSize: 500,
          }),
        );
        yield* f.file(
          "backfills/job/backfill.sql",
          `INSERT INTO daily ${query}`,
        );
        yield* f.file(
          "backfills/job/verify.sql",
          `SELECT NOT EXISTS (${query} EXCEPT ALL ${check}) AND NOT EXISTS (${check} EXCEPT ALL ${query}) AS ok`,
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

  it.effect("finishes a job whose range has no rows, whatever is set", () =>
    Effect.gen(function* () {
      const f = yield* counted({
        type: "DateTime",
        storage: "ORDER BY ts",
        create: january,
      });
      const url = new URL(f.url);
      url.search =
        "?clickhouse_setting_empty_result_for_aggregation_by_empty_set=1";
      expect((yield* f.job("run", url.href)).state).toBe("verified");
      expect(yield* f.copied).toBe(0);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "names a setting that the server does not let the user change",
    () =>
      Effect.gen(function* () {
        const f = yield* fresh("DateTime", january, 1000);
        const user = yield* role(f.url, [
          `SELECT, INSERT ON ${f.database}.*`,
          `SELECT ON ${f.journal}`,
          `SELECT, INSERT, CREATE TABLE ON ${f.backfills}`,
          "CREATE DATABASE ON clickbox.*",
        ]);
        yield* f.command(
          `ALTER USER ${user.name} SETTINGS force_primary_key = 1 CONST`,
        );
        yield* f.job("run", user.url, [
          nothing,
          /doesn't let this user change the setting force_primary_key, which this read needs\. It found nothing wrong\. Allow that change .* Then run the same command again\./,
        ]);
        expect(yield* f.copied).toBe(0);
      }),
  );

  // Such a profile refuses a query that reads a whole table.
  it.effect.skipIf(!createUsers)(
    "runs for a user whose queries must use an index",
    () =>
      Effect.gen(function* () {
        const f = yield* counted({
          type: "DateTime",
          storage: "PARTITION BY toYYYYMM(ts) ORDER BY ts",
          create: january,
        });
        for (const insert of visits) yield* f.command(insert);
        yield* f.command("TRUNCATE TABLE visit_counts");
        const user = yield* role(f.url, [
          `SELECT, INSERT ON ${f.database}.*`,
          `SELECT ON ${f.journal}`,
          `SELECT, INSERT, CREATE TABLE ON ${f.backfills}`,
          "CREATE DATABASE ON clickbox.*",
        ]);
        yield* f.command(
          `ALTER USER ${user.name} SETTINGS force_index_by_date = 1, force_primary_key = 1`,
        );
        expect((yield* f.job("run", user.url)).state).toBe("verified");
        expect(yield* f.copied).toBe(2000);
      }),
  );
});
