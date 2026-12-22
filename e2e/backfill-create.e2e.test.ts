import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { Database } from "@clickbox/core";
import { join } from "node:path";
import { clickboxJson } from "./fixtures.ts";
import { createUsers, fixture, role, serverTests } from "./server.ts";

const source = `CREATE TABLE sales (
  day Date, country String, shop UInt8, user Nullable(UInt32),
  amount Int32, bonus Nullable(Int32), price Decimal(9, 2), label String
) ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY day;`;

// Duplicates, a NULL key, a group whose values are all NULL, a sum of zero and
// a group in which every sum is zero.
const seed = `INSERT INTO sales VALUES
  ('2025-01-01','de',1,1,5,1,1.10,'a'),('2025-01-01','de',1,1,5,1,1.10,'a'),
  ('2025-01-01','de',1,NULL,7,NULL,2.00,'b'),('2025-01-01','de',1,NULL,1,3,0.50,'z'),
  ('2025-01-31','fr',1,2,4,NULL,3.00,'c'),('2025-01-31','fr',1,2,2,NULL,1.00,'d'),
  ('2025-02-01','fr',1,3,8,2,0.25,'e'),('2025-02-01','it',1,3,-8,5,0.25,'f'),
  ('2025-02-02','es',1,4,6,NULL,1.00,'g'),('2025-02-02','es',1,4,-6,NULL,-1.00,'h')`;

const keys = "day, country, shop, user";
const keyColumns =
  "day Date, country LowCardinality(String), shop UInt8, user Nullable(UInt32)";
const nullable = "SETTINGS allow_nullable_key = 1";
const jobs = [
  {
    name: "plain",
    engine: "MergeTree ORDER BY day",
    columns:
      "events UInt64, total Int64, extra Nullable(Int64), paid Decimal(38, 2), low Int32, high Nullable(Int32), first String, last LowCardinality(String)",
    query:
      "count() AS events, sum(amount) AS total, sum(bonus) AS extra, sum(price) AS paid, min(amount) AS low, max(bonus) AS high, min(label) AS first, max(label) AS last",
  },
  {
    name: "summed",
    engine: `SummingMergeTree PARTITION BY toYYYYMM(day) ORDER BY (country, day, shop, user) ${nullable}`,
    columns:
      "events UInt64, total Int64, extra Nullable(Int64), paid Decimal(38, 2)",
    query:
      "count() AS events, sum(amount) AS total, sum(bonus) AS extra, sum(price) AS paid",
  },
  {
    // Without a count, ClickHouse removes the group whose sums are all empty.
    name: "sparse",
    engine: `SummingMergeTree((total, paid)) ORDER BY (day, country, shop, user) ${nullable}`,
    columns: "total Int64, paid Decimal(38, 2)",
    query: "sum(amount) AS total, sum(price) AS paid",
  },
  {
    name: "states",
    engine: `AggregatingMergeTree PARTITION BY toYYYYMM(day) ORDER BY (day, country, shop, user) ${nullable}`,
    columns:
      "events SimpleAggregateFunction(sum, UInt64), total SimpleAggregateFunction(sum, Int64), extra SimpleAggregateFunction(sum, Nullable(Int64)), low SimpleAggregateFunction(min, Int32), last SimpleAggregateFunction(max, String), rows_state AggregateFunction(count), total_state AggregateFunction(sum, Int32), extra_state AggregateFunction(sum, Nullable(Int32)), low_state AggregateFunction(min, Nullable(Int32)), high_state AggregateFunction(max, String), mean AggregateFunction(avg, Int32), mean_extra AggregateFunction(avg, Nullable(Int32)), paid AggregateFunction(avg, Decimal(9, 2)), labels AggregateFunction(uniq, String), bonuses AggregateFunction(uniqExact, Nullable(Int32))",
    query:
      "count() AS events, sum(amount) AS total, sum(bonus) AS extra, min(amount) AS low, max(label) AS last, countState() AS rows_state, sumState(amount) AS total_state, sumState(bonus) AS extra_state, minState(bonus) AS low_state, maxState(label) AS high_state, avgState(amount) AS mean, avgState(bonus) AS mean_extra, avgState(price) AS paid, uniqState(label) AS labels, uniqExactState(bonus) AS bonuses",
  },
];

serverTests("Generated backfills", (it) => {
  it.effect(
    "generates jobs for several keys and aggregates, and each check fails on any wrong row",
    () =>
      Effect.gen(function* () {
        const { exec, command, rows, file, db, dir, fs } = yield* fixture;
        yield* file("schema/sales.sql", source);
        yield* exec(["migrate", "generate", "sales"]);
        yield* exec(["migrate", "apply"]);
        yield* command(seed);
        for (const { name, engine, columns, query } of jobs)
          yield* file(
            `schema/${name}.sql`,
            `CREATE TABLE ${name} (${keyColumns}, ${columns}) ENGINE = ${engine};
             CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT ${keys}, ${query} FROM sales GROUP BY ${keys};`,
          );
        yield* exec(["migrate", "generate", "totals"]);
        yield* exec(["migrate", "apply"]);

        const create = (name: string) => [
          "backfill",
          "create",
          name,
          "--view",
          name + "_mv",
          "--from",
          "2025-01-01",
          "--to",
          "2025-03-01",
          "--strategy",
          "partition",
        ];
        yield* exec(create("plain"), /--range-column day or shop/);
        yield* exec(
          [...create("plain"), "--range-column", "country"],
          /country is not/,
        );
        expect(yield* fs.exists(join(dir, "backfills"))).toBe(false);

        yield* Effect.forEach(jobs, ({ name, columns }) =>
          Effect.gen(function* () {
            const { verify } = yield* exec([
              ...create(name),
              "--range-column",
              "day",
            ]);
            const done = yield* exec([
              "backfill",
              "run",
              name,
              "--ingestion-paused",
            ]);
            expect([done.state, done.completed], name).toEqual(["verified", 2]);

            const ok = Effect.gen(function* () {
              const database = yield* Database;
              const [row] = yield* database.rows(verify, {
                from: "2025-01-01",
                to: "2025-03-01",
              });
              return Boolean((row as { ok: unknown }).ok);
            }).pipe(Effect.provide(db));
            // Merging the destination must not change the answer.
            if (name !== "plain")
              yield* command(`OPTIMIZE TABLE ${name} FINAL`);
            expect(yield* ok, name).toBe(true);

            // Copy the correct rows, then put a wrong version in their place.
            yield* command(
              `CREATE TABLE ${name}_good ENGINE = MergeTree ORDER BY n AS SELECT rowNumberInAllBlocks() AS n, * FROM ${name}`,
            );
            const all = (yield* rows(
              `SELECT toUInt32(n) AS n FROM ${name}_good WHERE ${name === "sparse" ? "total != 0 OR paid != 0" : "1"} ORDER BY n`,
            )) as { n: number }[];
            expect(all).toHaveLength(name === "sparse" ? 5 : 6);
            const put = (query: string) =>
              Effect.gen(function* () {
                yield* command(`TRUNCATE TABLE ${name}`);
                yield* command(`INSERT INTO ${name} ${query}`);
                return yield* ok;
              });
            const good = `SELECT * EXCEPT n FROM ${name}_good`;
            const changed = (column: string, value: string, n: number) =>
              `SELECT * EXCEPT n REPLACE (if(n = ${n}, ${value}, ${column}) AS ${column}) FROM ${name}_good`;
            expect(yield* put(good), name).toBe(true);
            // An empty group is not stored, so its absence is correct. A value
            // in its place is wrong.
            if (name === "sparse") {
              const empty = `${good} WHERE total = 0 AND paid = 0`;
              expect(yield* put(`${good} EXCEPT ALL ${empty}`)).toBe(true);
              expect(
                yield* put(
                  `${good} UNION ALL SELECT '2025-02-02', 'es', 1, 4, 1, 0`,
                ),
              ).toBe(false);
            }
            for (const { n } of all) {
              expect(
                yield* put(`${good} WHERE n != ${n}`),
                `missing ${n}`,
              ).toBe(false);
              expect(
                yield* put(`${good} UNION ALL ${good} WHERE n = ${n}`),
                `duplicated ${n}`,
              ).toBe(false);
              for (const declared of columns.split(/, (?=[a-z_]+ [A-Z])/)) {
                const [column, type] = declared.split(/ (.*)/) as [
                  string,
                  string,
                ];
                const state = /^AggregateFunction\((\w+)(?:, (.*))?\)$/.exec(
                  type,
                );
                const value = state
                  ? state[2]
                    ? `initializeAggregation('${state[1]}State', CAST(${state[2].includes("String") ? "'other'" : "999"} AS ${state[2]}))`
                    : "(SELECT countState() FROM numbers(9))"
                  : type.includes("String")
                    ? `concat(${column}, 'x')`
                    : type.includes("Nullable")
                      ? `if(isNull(${column}), 0, ${column} + 1)`
                      : `${column} + 1`;
                expect(
                  yield* put(changed(column, value, n)),
                  `${name}.${column} changed in ${n}`,
                ).toBe(false);
              }
              for (const [key, value] of [
                ["day", "day + 1"],
                ["country", "'xx'"],
                ["user", "if(isNull(user), 0, NULL)"],
              ] as const)
                expect(
                  yield* put(changed(key, value, n)),
                  `${name}.${key} changed in ${n}`,
                ).toBe(false);
            }
          }),
        );
      }),
    180_000,
  );

  it.effect(
    "accepts a duplicate only if it changes no result",
    () =>
      Effect.gen(function* () {
        const { exec, file, command, rows } = yield* fixture;
        // In group 1 the sum is zero and every w is NULL.
        const cases = [
          ["sum_state", "sum", "v", "Int32", true],
          ["avg_state", "avg", "w", "Nullable(Int32)", true],
          ["min_state", "min", "v", "Int32", true],
          ["max_state", "max", "v", "Int32", true],
          ["uniq_state", "uniq", "v", "Int32", true],
          ["exact_state", "uniqExact", "v", "Int32", true],
          ["sum_plain", "sum", "v", "Int64", false],
          ["min_plain", "min", "v", "Int32", false],
          ["max_plain", "max", "v", "Int32", false],
          ["min_tags", "min", "tags", "Array(String)", false],
        ] as const;
        yield* file(
          "schema/samples.sql",
          [
            "CREATE TABLE samples (id UInt32, v Int32, w Nullable(Int32), tags Array(LowCardinality(String)) MATERIALIZED [toString(v)]) ENGINE = MergeTree ORDER BY id;",
            ...cases.map(
              ([name, fn, column, type, state]) =>
                `CREATE TABLE ${name} (id UInt32, r ${state ? "" : "Simple"}AggregateFunction(${fn}, ${type})) ENGINE = AggregatingMergeTree ORDER BY id;
               CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT id, ${fn}${state ? "State" : ""}(${column}) AS r FROM samples GROUP BY id;`,
            ),
          ].join("\n"),
        );
        yield* exec(["migrate", "generate", "samples"]);
        yield* exec(["migrate", "apply"]);
        yield* command(
          "INSERT INTO samples VALUES (1, -1, NULL), (1, 1, NULL), (2, 3, 3), (2, 4, 5)",
        );
        const checks = new Map<string, string>();
        for (const [name] of cases) {
          const { verify } = yield* exec(
            `backfill create ${name} --view ${name}_mv --from 1 --to 9 --strategy range --batch-size 8`.split(
              " ",
            ),
          );
          expect(verify, name).toContain("Add count() to the view");
          checks.set(
            name,
            verify
              .replaceAll("{from:UInt64}", "1")
              .replaceAll("{to:UInt64}", "9"),
          );
        }
        const ok = (name: string) =>
          Effect.map(rows(checks.get(name)!), ([row]) =>
            Boolean((row as { ok: unknown }).ok),
          );
        const correct = ([name, fn, column, , state]: (typeof cases)[number]) =>
          Effect.gen(function* () {
            expect(yield* ok(name), name).toBe(true);
            const read = (value: string, table: string) =>
              rows(
                `SELECT id, toString(${value}) AS r FROM ${table} GROUP BY id ORDER BY id`,
              );
            expect(
              yield* read(`${fn}${state ? "Merge" : ""}(${name}.r)`, name),
              name,
            ).toEqual(yield* read(`${fn}(${column})`, "samples"));
          });
        for (const [name] of cases) {
          yield* command(
            `CREATE TABLE ${name}_good ENGINE = MergeTree ORDER BY id AS SELECT * FROM ${name}`,
          );
          yield* command(
            `INSERT INTO ${name} SELECT * FROM ${name} WHERE id = 1`,
          );
        }
        yield* Effect.forEach(cases, correct);
        yield* command("INSERT INTO samples VALUES (1, 7, 7), (2, 9, 9)");
        yield* Effect.forEach(cases, correct);

        yield* command("TRUNCATE TABLE samples");
        for (const [name] of cases) yield* command(`TRUNCATE TABLE ${name}`);
        yield* command(
          "INSERT INTO samples VALUES (1, -1, NULL), (1, 1, NULL), (2, 3, 3), (2, 4, 5)",
        );
        for (const [name] of cases) {
          expect(yield* ok(name), name).toBe(true);
          yield* command(`TRUNCATE TABLE ${name}`);
          yield* command(
            `INSERT INTO ${name} SELECT * FROM ${name}_good WHERE id = 2`,
          );
          expect(yield* ok(name), `${name} missing`).toBe(false);
          // The average of 3 and 5 is the same twice, but its state is not.
          if (name === "avg_state") {
            yield* command(`INSERT INTO ${name} SELECT * FROM ${name}_good`);
            expect(yield* ok(name), "avg_state duplicated").toBe(false);
            yield* command(`TRUNCATE TABLE ${name}`);
            yield* command(
              `INSERT INTO ${name} SELECT * FROM ${name}_good WHERE id = 2`,
            );
          }
          // Group 1 with the result of group 2.
          yield* command(
            `INSERT INTO ${name} SELECT 1, r FROM ${name}_good WHERE id = 2`,
          );
          expect(yield* ok(name), `${name} changed`).toBe(false);
        }
      }),
    60_000,
  );

  it.effect("refuses jobs whose check could pass on wrong rows", () =>
    Effect.gen(function* () {
      const { exec, file, dir, fs } = yield* fixture;
      yield* file(
        "schema/odd.sql",
        `CREATE TABLE odd (\`NULL\` UInt32, v UInt32) ENGINE = MergeTree ORDER BY v;
         CREATE TABLE reserved (\`NULL\` UInt32, n UInt64) ENGINE = MergeTree ORDER BY n;
         CREATE MATERIALIZED VIEW reserved_mv TO reserved AS SELECT \`NULL\`, sum(v) AS n FROM odd GROUP BY \`NULL\`;
         CREATE TABLE replaced (id UInt32, n UInt64) ENGINE = ReplacingMergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW replaced_mv TO replaced AS SELECT id, count() AS n FROM events GROUP BY id;
         CREATE TABLE short (id UInt32, n UInt8) ENGINE = MergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW short_mv TO short AS SELECT id, count() AS n FROM events GROUP BY id;
         CREATE TABLE expiring (id UInt32, n UInt64) ENGINE = SummingMergeTree ORDER BY id TTL toDateTime(id) + INTERVAL 1 DAY DELETE WHERE rowNumberInBlock() = 1;
         CREATE MATERIALIZED VIEW expiring_mv TO expiring AS SELECT id, count() AS n FROM events GROUP BY id;
         CREATE TABLE lasting (id UInt32, n UInt64) ENGINE = SummingMergeTree ORDER BY id TTL toDateTime(id) + INTERVAL 90 YEAR DELETE WHERE id > 5;
         CREATE MATERIALIZED VIEW lasting_mv TO lasting AS SELECT id, count() AS n FROM events GROUP BY id;
         CREATE TABLE rolls (id UInt32, k UInt32 ALIAS rand() % 2, twice UInt32 ALIAS id * 2) ENGINE = MergeTree ORDER BY id;
         CREATE TABLE rolled (k UInt32, n UInt64) ENGINE = MergeTree ORDER BY k;
         CREATE MATERIALIZED VIEW rolled_mv TO rolled AS SELECT k, count() AS n FROM rolls GROUP BY k;
         CREATE TABLE doubled (twice UInt32, n UInt64) ENGINE = MergeTree ORDER BY twice;
         CREATE MATERIALIZED VIEW doubled_mv TO doubled AS SELECT twice, count() AS n FROM rolls GROUP BY twice;`,
      );
      yield* exec(["migrate", "generate", "odd"]);
      for (const name of ["29990101000000_late", "29990101000001_view"])
        yield* fs.makeDirectory(join(dir, "migrations", name));
      yield* file(
        "migrations/29990101000000_late/migration.sql",
        "ALTER TABLE rolls ADD COLUMN late UInt32 DEFAULT rand() % 2;",
      );
      yield* file(
        "migrations/29990101000001_view/migration.sql",
        `CREATE TABLE added (id UInt32, total UInt64) ENGINE = MergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW added_mv TO added AS SELECT id, sum(late) AS total FROM rolls GROUP BY id;
         CREATE TABLE unsure (id UInt32) ENGINE = MergeTree ORDER BY id;
         ALTER TABLE unsure ADD COLUMN n UInt64 DEFAULT rand();
         CREATE MATERIALIZED VIEW unsure_mv TO unsure AS SELECT id, count() AS n FROM events GROUP BY id;`,
      );
      for (const [view, reason] of [
        ["reserved", /Cannot split batches by NULL/],
        ["replaced", /uses ReplacingMergeTree/],
        ["short", /n must have type UInt64/],
        ["expiring", /TTL that can treat rows/],
        ["rolled", /k is an ALIAS column/],
        ["added", /late was added to rolls/],
        ["unsure", /n was added to unsure/],
      ] as const)
        yield* exec(
          `backfill create job --view ${view}_mv --from 1 --to 9 --batch-size 4`.split(
            " ",
          ),
          reason,
        );
      for (const view of ["doubled", "lasting"])
        yield* exec(
          `backfill create ${view} --view ${view}_mv --from 1 --to 9 --batch-size 4`.split(
            " ",
          ),
        );
    }),
  );

  it.effect("waits for later changes to the tables, and for full results", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows, dir, fs, url, migrations, cwd } =
        yield* fixture;
      yield* command("INSERT INTO events VALUES (1),(1),(2)");
      const migration = (name: string, sql: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(join(dir, "migrations", name));
          yield* file(`migrations/${name}/migration.sql`, sql);
        });
      yield* migration(
        "29990101000000_counts",
        `CREATE TABLE counts (id UInt32, n UInt64 TTL toDateTime(id) + INTERVAL 1 DAY) ENGINE = MergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW counts_mv TO counts AS SELECT id, count() AS n FROM events GROUP BY id;
         CREATE TABLE wide (id UInt128, n UInt128) ENGINE = MergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW wide_mv TO wide AS SELECT id, count() AS n FROM events GROUP BY id;`,
      );
      yield* exec(["migrate", "apply"]);
      yield* migration(
        "29990101000001_keep",
        `ALTER TABLE counts MODIFY COLUMN n REMOVE TTL;
         CREATE TABLE IF NOT EXISTS wide (id UInt32) ENGINE = MergeTree ORDER BY id;`,
      );
      yield* migration(
        "29990101000002_finish",
        "ALTER TABLE counts ADD COLUMN extra UInt8;",
      );
      yield* file(
        "migrations/29990101000002_finish/requires.json",
        JSON.stringify({ backfill: "counts" }),
      );
      const create = (name: string) =>
        exec(
          `backfill create ${name} --view ${name}_mv --from 1 --to 9 --batch-size 8`.split(
            " ",
          ),
        );
      expect((yield* create("counts")).spec.requires).toBe(
        "29990101000001_keep",
      );
      const { spec } = yield* create("wide");
      expect(spec.requires).toBe("29990101000000_counts");
      expect(spec).not.toHaveProperty("version");
      const run = (name: string) => [
        "backfill",
        "run",
        name,
        "--ingestion-paused",
      ];
      yield* exec(run("counts"), /Apply prerequisite 29990101000001_keep/);

      yield* command("DELETE FROM events WHERE id = 2");
      const limited = new URL(url);
      for (const [setting, value] of [
        ["max_rows_to_group_by", "1000"],
        ["group_by_overflow_mode", "any"],
        ["apply_deleted_mask", "0"],
        ["use_query_cache", "1"],
      ] as const)
        limited.searchParams.set("ch_" + setting, value);
      const done = yield* clickboxJson(
        [...run("wide"), migrations],
        limited.href,
        undefined,
        cwd,
      );
      expect(done.state).toBe("verified");
      expect(yield* rows("SELECT toUInt32(n) AS n FROM wide")).toEqual([
        { n: 2 },
      ]);
    }),
  );

  it.effect.skipIf(!createUsers)(
    "names the settings that the server does not let it change",
    () =>
      Effect.gen(function* () {
        const p = yield* fixture;
        yield* p.command("INSERT INTO events VALUES (1),(1),(2)");
        yield* p.file(
          "schema/counts.sql",
          `CREATE TABLE counts (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id;
           CREATE MATERIALIZED VIEW counts_mv TO counts AS SELECT id, count() AS n FROM events GROUP BY id;`,
        );
        yield* p.exec(["migrate", "generate", "counts"]);
        yield* p.exec(["migrate", "apply"]);
        yield* p.exec(
          "backfill create job --view counts_mv --from 1 --to 9 --batch-size 4".split(
            " ",
          ),
        );
        const user = yield* role(p.url, [
          `SELECT, INSERT ON ${p.database}.*`,
          `SELECT ON ${p.journal}`,
          `SELECT, INSERT, CREATE TABLE ON ${p.backfills}`,
          "CREATE DATABASE ON clickbox.*",
        ]);
        // The limit would also hide the setting from Clickbox.
        const fix = (value: string) =>
          p.command(
            `ALTER USER ${user.name} SETTINGS group_by_overflow_mode = '${value}' CONST, limit = 1`,
          );
        const act = (action: string, failure?: RegExp) =>
          clickboxJson(
            ["backfill", action, "job", "--ingestion-paused", p.migrations],
            user.url,
            failure,
            p.cwd,
          );
        // Stop halfway, because released jobs can be in that state too.
        yield* clickboxJson(
          [
            ..."backfill run job --ingestion-paused --batches 1".split(" "),
            p.migrations,
          ],
          user.url,
          undefined,
          p.cwd,
        );
        yield* fix("any");
        yield* act(
          "resume",
          /group_by_overflow_mode = 'throw' \(now ('any'|unknown)\)/,
        );
        yield* fix("throw");
        expect((yield* act("resume")).state).toBe("verified");
      }),
  );

  it.effect("compares columns that are named like values", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows } = yield* fixture;
      yield* file(
        "schema/named.sql",
        `CREATE TABLE named (id UInt32, \`true\` UInt64) ENGINE = MergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW named_mv TO named AS SELECT id, count() AS \`true\` FROM events GROUP BY id;`,
      );
      yield* exec(["migrate", "generate", "named"]);
      yield* command(
        "CREATE TABLE named (id UInt32, `true` UInt64) ENGINE = MergeTree ORDER BY id",
      );
      const { verify } = yield* exec(
        "backfill create job --view named_mv --from 1 --to 9 --strategy range --batch-size 8".split(
          " ",
        ),
      );
      const ok = rows(
        verify.replaceAll("{from:UInt64}", "1").replaceAll("{to:UInt64}", "9"),
      );
      yield* command("INSERT INTO events VALUES (2)");
      yield* command("INSERT INTO named VALUES (2, 1)");
      expect(yield* ok).toEqual([{ ok: 1 }]);
      yield* command("TRUNCATE TABLE named");
      yield* command("INSERT INTO named VALUES (2, 555)");
      expect(yield* ok).toEqual([{ ok: 0 }]);
    }),
  );

  // Above 65,536 values, uniq keeps a sample. A set with missing values can then
  // have the same estimate, and another one after the next insert.
  it.effect("finds missing values behind an equal uniq estimate", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows } = yield* fixture;
      yield* file(
        "schema/visits.sql",
        `CREATE TABLE visits (id UInt32, user UInt64, guest Nullable(UInt64)) ENGINE = MergeTree ORDER BY id;
         CREATE TABLE plain (id UInt32, u AggregateFunction(uniq, UInt64)) ENGINE = AggregatingMergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW plain_mv TO plain AS SELECT id, uniqState(user) AS u FROM visits GROUP BY id;
         CREATE TABLE nulls (id UInt32, u AggregateFunction(uniq, Nullable(UInt64))) ENGINE = AggregatingMergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW nulls_mv TO nulls AS SELECT id, uniqState(guest) AS u FROM visits GROUP BY id;`,
      );
      yield* exec(["migrate", "generate", "visits"]);
      yield* exec(["migrate", "apply"]);
      const visits = (count: number) =>
        `SELECT 1 AS id, 1000000 + number AS user, user AS guest FROM numbers(${count})`;
      yield* command("INSERT INTO visits " + visits(65700));
      const estimate = (query: string) =>
        Effect.map(rows(query), ([row]) => (row as { n: number }).n);
      const full = yield* estimate(
        "SELECT toUInt32(uniq(user)) AS n FROM visits",
      );
      expect(full).toBeLessThan(65537);
      for (const [name, column] of [
        ["plain", "user"],
        ["nulls", "guest"],
      ] as const) {
        const { verify } = yield* exec(
          `backfill create ${name} --view ${name}_mv --from 1 --to 9 --batch-size 8`.split(
            " ",
          ),
        );
        const ok = rows(
          verify
            .replaceAll("{from:UInt64}", "1")
            .replaceAll("{to:UInt64}", "9"),
        );
        // The view filled the table in several parts, in another order.
        expect(yield* ok, name).toEqual([{ ok: 1 }]);
        yield* command(`TRUNCATE TABLE ${name}`);
        yield* command(
          `INSERT INTO ${name} SELECT id, uniqState(${name === "plain" ? "user" : "toNullable(guest)"}) FROM (${visits(full)}) GROUP BY id`,
        );
        expect(
          yield* estimate(`SELECT toUInt32(uniqMerge(u)) AS n FROM ${name}`),
          name,
        ).toBe(full);
        expect(yield* ok, name).toEqual([{ ok: 0 }]);
        yield* command(`TRUNCATE TABLE ${name}`);
        yield* command(
          `INSERT INTO ${name} SELECT id, uniqState(${column}) FROM visits GROUP BY id, user % 7`,
        );
        expect(yield* ok, name).toEqual([{ ok: 1 }]);

        // Only values that no sample keeps. Both samples are then empty, at two
        // rates, with the same estimate and length. The end of a state with one
        // value is its hash.
        const missed = (last: string) =>
          `SELECT 1 AS id, number AS user, user AS guest FROM (SELECT number, hex(initializeAggregation('uniqState', number)) AS state FROM numbers(400000)) WHERE length(state) <= 14 AND position('${last}', substring(state, -7, 1)) > 0`;
        yield* command("TRUNCATE TABLE visits");
        yield* command("INSERT INTO visits " + missed("1235679ABDEF"));
        yield* command(`TRUNCATE TABLE ${name}`);
        yield* command(
          `INSERT INTO ${name} SELECT id, uniqState(${name === "plain" ? "user" : "toNullable(guest)"}) FROM (${missed("13579BDF")}) GROUP BY id`,
        );
        const state = (value: string, table: string) =>
          rows(
            `SELECT toString(finalizeAggregation(s)) AS n, toString(length(hex(s))) AS size FROM (SELECT ${value} AS s FROM ${table})`,
          );
        expect(yield* state("uniqMergeState(u)", name), name).toEqual(
          yield* state(`uniqState(${column})`, "visits"),
        );
        expect(yield* ok, name).toEqual([{ ok: 0 }]);
        for (const table of ["visits", "plain", "nulls"])
          yield* command("TRUNCATE TABLE " + table);
        yield* command("INSERT INTO visits " + visits(65700));
      }
    }),
  );

  // Both sides then have the same number of values and the same estimate.
  it.effect("finds swapped values in small and in sampled sets", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows } = yield* fixture;
      const cases = [
        ["plain", "uniq", "UInt64", "user"],
        ["nulls", "uniq", "Nullable(UInt64)", "toNullable(user)"],
        ["precise", "uniqExact", "UInt64", "user"],
      ] as const;
      yield* file(
        "schema/visits.sql",
        [
          "CREATE TABLE visits (id UInt32, user UInt64, guest Nullable(UInt64)) ENGINE = MergeTree ORDER BY id;",
          ...cases.map(
            ([name, fn, type]) =>
              `CREATE TABLE ${name} (id UInt32, u AggregateFunction(${fn}, ${type})) ENGINE = AggregatingMergeTree ORDER BY id;
               CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT id, ${fn}State(${name === "nulls" ? "guest" : "user"}) AS u FROM visits GROUP BY id;`,
          ),
        ].join("\n"),
      );
      yield* exec(["migrate", "generate", "visits"]);
      yield* exec(["migrate", "apply"]);
      const checks = new Map<string, string>();
      for (const [name] of cases) {
        const { verify } = yield* exec(
          `backfill create ${name} --view ${name}_mv --from 1 --to 9 --batch-size 8`.split(
            " ",
          ),
        );
        checks.set(
          name,
          verify
            .replaceAll("{from:UInt64}", "1")
            .replaceAll("{to:UInt64}", "9"),
        );
      }
      // 200,000 values are sampled at a lower rate than 100,000.
      for (const count of [2, 100_000, 200_000]) {
        yield* command("TRUNCATE TABLE visits");
        for (const [name] of cases) yield* command(`TRUNCATE TABLE ${name}`);
        yield* command(
          `INSERT INTO visits SELECT 1, number, number FROM numbers(${count})`,
        );
        // Find a value that the sample holds, and one outside the set that it
        // would hold. Only these change the state.
        const [pick] = (yield* rows(
          `WITH (SELECT length(hex(uniqState(number))) FROM numbers(${count})) AS full
           SELECT
             (SELECT toUInt32(min(v)) FROM (SELECT v FROM (SELECT arrayJoin(range(least(${count}, 40))) AS v, number FROM numbers(${count})) GROUP BY v HAVING length(hex(uniqStateIf(number, number != v))) < full)) AS old,
             (SELECT toUInt32(min(v)) FROM (SELECT v FROM (SELECT ${count} + arrayJoin(range(40)) AS v, number FROM numbers(${count + 40})) GROUP BY v HAVING length(hex(uniqStateIf(number, number < ${count} OR number = v))) > full)) AS new`,
        )) as { old: number; new: number }[];
        const swapped = `SELECT 1 AS id, if(number = ${pick!.old}, ${pick!.new}, number)::UInt64 AS user FROM numbers(${count})`;
        for (const [name, fn, , column] of cases) {
          const label = `${name} ${count}`;
          const ok = rows(checks.get(name)!);
          const state = Effect.map(
            rows(
              `SELECT toString(${fn}Merge(u)) AS n, toString(length(hex(${fn}MergeState(u)))) AS size FROM ${name}`,
            ),
            ([row]) => row,
          );
          expect(yield* ok, label).toEqual([{ ok: 1 }]);
          const right = yield* state;
          yield* command(`TRUNCATE TABLE ${name}`);
          yield* command(
            `INSERT INTO ${name} SELECT id, ${fn}State(${column}) FROM (${swapped}) GROUP BY id`,
          );
          expect(yield* state, label).toEqual(right);
          expect(yield* ok, label).toEqual([{ ok: 0 }]);
        }
      }
    }),
  );

  it.effect("fills a single count in an AggregatingMergeTree", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows } = yield* fixture;
      yield* command("INSERT INTO events VALUES (1),(1),(2)");
      yield* file(
        "schema/counts.sql",
        `CREATE TABLE stored (id UInt32, n AggregateFunction(count)) ENGINE = AggregatingMergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW stored_mv TO stored AS SELECT id, countState() AS n FROM events GROUP BY id;
         CREATE TABLE simple (id UInt32, n SimpleAggregateFunction(sum, UInt64)) ENGINE = AggregatingMergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW simple_mv TO simple AS SELECT id, count() AS n FROM events GROUP BY id;`,
      );
      yield* exec(["migrate", "generate", "counts"]);
      yield* exec(["migrate", "apply"]);
      for (const name of ["stored", "simple"]) {
        const { spec, verify } = yield* exec(
          `backfill create ${name} --view ${name}_mv --from 1 --to 9 --batch-size 8`.split(
            " ",
          ),
        );
        // The first release already supported this one, so its files stay.
        if (name === "simple") {
          expect(spec).not.toHaveProperty("version");
          expect(verify).toBe(
            "SELECT NOT EXISTS (SELECT id, count() AS n FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64} GROUP BY id EXCEPT ALL SELECT id, n FROM simple WHERE id >= {from:UInt64} AND id < {to:UInt64}) AND NOT EXISTS (SELECT id, n FROM simple WHERE id >= {from:UInt64} AND id < {to:UInt64} EXCEPT ALL SELECT id, count() AS n FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64} GROUP BY id) AS ok",
          );
        }
        expect(
          (yield* exec(["backfill", "run", name, "--ingestion-paused"])).state,
        ).toBe("verified");
      }
      expect(
        yield* rows(
          "SELECT toUInt32(countMerge(n)) AS stored, (SELECT toUInt32(sum(n)) FROM simple) AS simple FROM stored",
        ),
      ).toEqual([{ stored: 3, simple: 3 }]);
    }),
  );

  it.effect("keeps line breaks in column names", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows } = yield* fixture;
      yield* file(
        "schema/lines.sql",
        `CREATE TABLE lines (id UInt32, \`x\nvalue\` UInt32, \`x\n  value\` UInt32) ENGINE = MergeTree ORDER BY id;
         CREATE TABLE summed (id UInt32, \`all\nof it\` UInt64) ENGINE = MergeTree ORDER BY id;
         CREATE MATERIALIZED VIEW summed_mv TO summed AS SELECT id, sum(\`x\nvalue\`) AS \`all\nof it\` FROM lines GROUP BY id;`,
      );
      yield* exec(["migrate", "generate", "lines"]);
      yield* exec(["migrate", "apply"]);
      yield* command("INSERT INTO lines VALUES (1, 1, 99)");
      const { verify } = yield* exec(
        "backfill create job --view summed_mv --from 1 --to 9 --strategy range --batch-size 8".split(
          " ",
        ),
      );
      const ok = rows(
        verify.replaceAll("{from:UInt64}", "1").replaceAll("{to:UInt64}", "9"),
      );
      expect(yield* ok).toEqual([{ ok: 1 }]);
      yield* command("TRUNCATE TABLE summed");
      yield* command("INSERT INTO summed VALUES (1, 99)");
      expect(yield* ok).toEqual([{ ok: 0 }]);
    }),
  );

  // top needs quotes at the start of a query, but not where these files use it.
  it.effect.each(["n", "top"])(
    "keeps the files of a view with one key and count() AS %s",
    (n) =>
      Effect.gen(function* () {
        const { exec, file, dir, fs } = yield* fixture;
        yield* file(
          "schema/counts.sql",
          `CREATE TABLE counts (id UInt32, ${n} UInt64) ENGINE = Memory;
         CREATE MATERIALIZED VIEW counts_mv TO counts AS SELECT id, count() AS ${n} FROM events GROUP BY id;`,
        );
        yield* exec(["migrate", "generate", "counts"]);
        const create = (name: string, ...args: string[]) =>
          Effect.gen(function* () {
            yield* exec(
              `backfill create ${name} --view counts_mv --from 1 --to 9 --batch-size 4`
                .split(" ")
                .concat(args),
            );
            const read = (path: string) =>
              fs.readFileString(join(dir, "backfills", name, path));
            return [yield* read("backfill.sql"), yield* read("verify.sql")];
          });
        const range = "id >= {from:UInt64} AND id < {to:UInt64}";
        const query = `SELECT id, count() AS ${n} FROM events WHERE ${range} GROUP BY id`;
        const stored = `SELECT id, ${n} FROM counts WHERE ${range}`;
        const verify = `SELECT NOT EXISTS (${query} EXCEPT ALL ${stored}) AND NOT EXISTS (${stored} EXCEPT ALL ${query}) AS ok\n`;
        expect(yield* create("old")).toEqual([
          `INSERT INTO counts ${query}\n`,
          verify,
        ]);
        expect(yield* create("ranged", "--strategy", "range")).toEqual([
          `INSERT INTO counts (id, ${n}) ${query}\n`,
          verify,
        ]);
      }),
  );
});
