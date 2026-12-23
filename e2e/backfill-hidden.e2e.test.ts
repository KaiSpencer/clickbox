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
     CREATE TABLE visit_counts (ts ${options.type}, n UInt64) ENGINE = SummingMergeTree ORDER BY ts;
     CREATE MATERIALIZED VIEW visits_mv TO visit_counts AS SELECT ts, count() AS n FROM visits GROUP BY ts;`,
  );
  yield* f.exec(["migrate", "generate", "visits"]);
  yield* f.exec(["migrate", "apply"]);
  const created = yield* f.exec(
    `backfill create job --view visits_mv ${options.create}`.split(" "),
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
      const { job, released, addMigration, exec } = yield* moved(
        "PARTITION BY toYYYYMM(ts) ORDER BY id",
      );
      expect((yield* job("run", released)).state).toBe("verified");
      yield* addMigration("note", "ALTER TABLE visits ADD COLUMN note UInt8");
      yield* exec(["migrate", "apply"]);
      yield* job("reverify", undefined, skips);
    }),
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
