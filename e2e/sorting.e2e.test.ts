import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { diagnostic } from "@clickbox/analyzer/diagnostics";
import { compileBindings } from "@clickbox/analyzer/query";
import { query } from "clickbox";
import type { Fields } from "clickbox/sql";
import { documented } from "./documented.ts";
import { database, serverTests } from "./server.ts";

const named = documented("## Let the caller choose the sort order");
const columns = documented("### Choose a column and a direction");
const row = {
  user_id: "UInt64",
  occurred_at: "DateTime('UTC')",
  action: "LowCardinality(String)",
};
const matching = 50_000;

const setup = Effect.gen(function* () {
  const target = yield* database;
  yield* target.seed([
    `CREATE TABLE activity (
      workspace_id UInt64, user_id UInt64, occurred_at DateTime('UTC'),
      action LowCardinality(String)
    ) ENGINE = MergeTree ORDER BY (workspace_id, occurred_at)
    SETTINGS index_granularity = 128`,
    `INSERT INTO activity SELECT number % 4, cityHash64(number) % 1000,
      toDateTime('2026-01-01 00:00:00', 'UTC') + number, 'a'
    FROM numbers(${matching * 4})`,
    "OPTIMIZE TABLE activity FINAL",
  ]);
  const check = (sql: string) =>
    Effect.flatMap(Database, (db) =>
      analyze(sql).pipe(Effect.provideService(AnalysisEngine, db)),
    ).pipe(Effect.provide(target.db));
  const run = (sql: string, params: Fields, values: Record<string, string>) =>
    Effect.promise(async () => {
      const compiled = compileBindings(sql, params);
      const rows = await query({ compiled }, params).run(target.client, {
        workspaceId: 3n,
        size: 10,
        ...values,
      });
      const result = await target.client.query({
        query: compiled,
        query_params: { workspaceId: "3", size: 10, ...values },
        format: "JSON",
      });
      const { statistics } = await result.json();
      return { rows, read: statistics!.rows_read };
    });
  // Whether ClickHouse follows the sorting key instead of sorting every row.
  const usesKey = (
    sql: string,
    params: Fields,
    values: Record<string, string>,
  ) =>
    Effect.promise(async () => {
      const compiled = compileBindings("EXPLAIN actions = 1 " + sql, params);
      const plan = await query({ compiled }, params).run(target.client, {
        workspaceId: 3n,
        size: 10,
        ...values,
      });
      return plan.some((line) =>
        /Prefix sort description:.*occurred_at/.test(String(line.explain)),
      );
    });
  return { client: target.client, check, run, usesKey };
});

serverTests("Sorting", (it) => {
  it.effect(
    "returns the rows of a fixed ORDER BY and uses the sorting key",
    () =>
      Effect.gen(function* () {
        const { client, check, run, usesKey } = yield* setup;
        const cases = [
          [named, { sort: "newest" }, "occurred_at DESC", true],
          [named, { sort: "oldest" }, "occurred_at", true],
          [named, { sort: "user" }, "user_id, occurred_at DESC", false],
          [columns, { sort: "occurred_at", dir: "asc" }, "occurred_at", true],
          [
            columns,
            { sort: "occurred_at", dir: "desc" },
            "occurred_at DESC",
            true,
          ],
          [
            columns,
            { sort: "user_id", dir: "asc" },
            "user_id, occurred_at DESC",
            false,
          ],
          [
            columns,
            { sort: "user_id", dir: "desc" },
            "user_id DESC, occurred_at DESC",
            false,
          ],
        ] as const;
        for (const [sql, values, order, key] of cases) {
          const label = JSON.stringify(values);
          const analysis = yield* check(sql);
          expect(analysis).toMatchObject({ row, dynamic: undefined });
          const expected = yield* Effect.promise(() =>
            query(
              `SELECT user_id, occurred_at, action FROM activity WHERE workspace_id = 3 ORDER BY ${order} LIMIT 10`,
              {},
            ).run(client, {}),
          );
          const { rows, read } = yield* run(sql, analysis.params, values);
          expect(rows, label).toEqual(expected);
          expect(yield* usesKey(sql, analysis.params, values), label).toBe(key);
          // Only the last line can stop at the first rows.
          if (order === "occurred_at DESC")
            expect(read, label).toBeLessThan(matching / 10);
        }
      }),
  );

  // If ClickHouse learns to use the key here, relax the warning in the docs.
  it.effect("reads every row in the forms the docs warn about", () =>
    Effect.gen(function* () {
      const { check, run, usesKey } = yield* setup;
      const { params } = yield* check(named);
      const values = { sort: "oldest" };
      const { rows: expected } = yield* run(named, params, values);
      for (const slow of [
        named.replace(/defaultValueOfArgumentType\(\w+\)/g, "NULL"),
        named.replace(
          /if\((sort_by = '\w+'), (\w+), defaultValueOfArgumentType\(\w+\)\)/g,
          "CASE WHEN $1 THEN $2 END",
        ),
      ]) {
        expect(slow).not.toContain("defaultValue");
        const { rows, read } = yield* run(slow, params, values);
        expect(rows).toEqual(expected);
        expect(yield* usesKey(slow, params, values)).toBe(false);
        expect(read).toBeGreaterThanOrEqual(matching);
      }
    }),
  );

  it.effect("names the choice that has a mistake", () =>
    Effect.gen(function* () {
      const { check } = yield* setup;
      const fails = (sql: string) =>
        check(sql).pipe(Effect.flip, Effect.map(diagnostic));
      for (const [sql, message] of [
        [
          named.replace("'oldest', occurred_at", "'oldest', occured_at"),
          'UNKNOWN_IDENTIFIER occured_at when sort is "oldest"',
        ],
        [
          named.replace("'user', user_id", "'newest', usr_id"),
          'UNKNOWN_IDENTIFIER usr_id when sort is "newest"',
        ],
        [
          columns.replace("'desc', user_id", "'desc', usr_id"),
          'UNKNOWN_IDENTIFIER usr_id when sort is "user_id" and dir is "desc"',
        ],
        [
          "SELECT user_id FROM activity WHERE if({all:Nullable(Bool)} IS NULL, nope, 1)",
          "UNKNOWN_IDENTIFIER nope when all is null",
        ],
        // Read from the message, which the HTTP client shortens.
        [
          "WITH JSONExtract(action, {key:String}, 'Tuple(status String)') AS event SELECT user_id FROM activity WHERE event.status = 'failed' AND if({b:Bool}, nope, 1)",
          "UNKNOWN_IDENTIFIER nope when b is true",
        ],
      ] as const)
        expect(yield* fails(sql)).toEqual({ code: "CB1003", message });
      // Sample text that is not a number, a date or a time zone.
      for (const branch of [
        "user_id = {x:String}",
        "occurred_at >= {x:String}",
        "toDate({x:String}) = today()",
        "toStartOfInterval(occurred_at, INTERVAL 1 DAY, {x:String}) = now()",
        "intDiv(user_id, {n:UInt8}) = 1",
      ])
        expect(
          yield* check(
            `SELECT user_id FROM activity WHERE if({on:Bool}, ${branch}, 1)`,
          ),
          branch,
        ).toMatchObject({ row: { user_id: "UInt64" } });
    }),
  );
});
