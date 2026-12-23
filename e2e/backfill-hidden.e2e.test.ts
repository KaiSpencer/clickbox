import { readFile } from "node:fs/promises";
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
}) {
  const f = yield* fixture;
  // The fixture has a table called events.
  yield* f.file(
    "schema/visits.sql",
    `CREATE TABLE visits (ts ${options.type}, id UInt32) ENGINE = MergeTree ${options.storage};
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
  return { ...f, created, job, released: released.url, copied };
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
  /visit_counts already has rows of this job, but they are not verified\. ClickHouse skips some rows of visits when it filters by ts.*Empty visit_counts, copy visits into a new table and create a new job for that under another name/;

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
        const results = yield* Effect.forEach(
          sources,
          ([type, range], i) =>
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
              return /Nothing was copied\. ClickHouse skips some rows of s\d+ when it filters by k,/.test(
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
      yield* job("reverify", undefined, skips);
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
    // Every insert of a batch, and whether anything counts as uncertain.
    const state = Effect.gen(function* () {
      const { completed, total, state } = yield* clickboxJson(
        ["backfill", "status", "job", f.migrations],
        f.url,
        undefined,
        f.cwd,
      );
      return { completed, total, state, copied: yield* f.copied };
    });
    return { ...f, state };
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
        { concurrency: 2 },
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
      // The same rows, copied without a mistake.
      yield* f.command("TRUNCATE TABLE visit_counts");
      yield* f.command(
        "INSERT INTO visit_counts SELECT ts, count() FROM visits GROUP BY ts",
      );
      expect(yield* differences).toEqual([]);
      yield* f.command(
        "INSERT INTO visit_counts SELECT ts, count() FROM visits GROUP BY ts",
      );
      expect(yield* differences).toEqual([
        [1000, 2000],
        [1000, 2000],
      ]);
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
