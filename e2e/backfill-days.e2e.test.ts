import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { createUsers, database, serverTests } from "./server.ts";
import { userName } from "./setup.ts";

serverTests("Days of a backfill", (it) => {
  // A column without a time zone must follow the server, whoever inserts. If
  // the session decided, a view and a job could disagree about a day.
  it.effect.skipIf(!createUsers)(
    "reads toDate of a DateTime in the server's time zone for every session",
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
