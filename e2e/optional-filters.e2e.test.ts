import { readFileSync } from "node:fs";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { AnalysisEngine, Database } from "@clickbox/core";
import { analyze } from "@clickbox/analyzer";
import { compileBindings } from "@clickbox/analyzer/query";
import { InvalidParameter, query } from "clickbox";
import type { Fields, Value } from "clickbox/sql";
import { database, serverTests } from "./server.ts";

// Run the documented SQL itself, so the page cannot recommend a slow form.
const page = readFileSync(
  new URL("../docs/native-sql.md", import.meta.url),
  "utf8",
);
function documented(heading: string) {
  const sql = page.split("\n" + heading + "\n")[1]?.match(/```sql\n(.*?)```/s);
  if (!sql?.[1]) throw Error("Missing SQL under " + heading);
  return sql[1];
}
const filters = documented("## Optional filters");
const missing = documented("### Filter for missing values");

const imported = (sql: string, params: Fields) =>
  query({ compiled: compileBindings(sql, params) }, params);

const setup = Effect.gen(function* () {
  const target = yield* database;
  yield* target.seed([
    // The skipping index on id is the only way to skip rows by id.
    `CREATE TABLE events (
      workspace_id UInt64, name LowCardinality(String), created_at DateTime('UTC'),
      id UInt64, country Nullable(String),
      INDEX by_id id TYPE minmax GRANULARITY 1
    ) ENGINE = MergeTree PARTITION BY toYYYYMM(created_at)
    ORDER BY (workspace_id, name, created_at) SETTINGS index_granularity = 64`,
    `INSERT INTO events SELECT number % 4, 'n' || toString(intDiv(number, 4) % 10),
      toDateTime('2026-01-01 00:00:00', 'UTC') + number * 600, number,
      if(number % 3 = 0, NULL, 'GB')
    FROM numbers(20000)`,
    "OPTIMIZE TABLE events FINAL",
  ]);
  const describe = (sql: string) =>
    Effect.flatMap(Database, (db) =>
      analyze(sql).pipe(Effect.provideService(AnalysisEngine, db)),
    ).pipe(Effect.provide(target.db));
  // Conditions and granule counts of every index ClickHouse considered.
  // The search algorithm is left out: a filter with OR can use another one to
  // select the same granules.
  const indexes = (
    sql: string,
    params: Fields = {},
    values: Record<string, Value> = {},
  ) =>
    Effect.promise(async () => {
      const explain = imported("EXPLAIN json = 1, indexes = 1 " + sql, params);
      const rows = await explain.run(target.client, values);
      const found: Record<string, unknown>[] = [];
      JSON.parse(rows.map((r) => r.explain).join("\n"), (key, value) => {
        if (key === "Indexes") found.push(...value);
        return key === "Search Algorithm" ? undefined : value;
      });
      expect(found.length).toBeGreaterThan(0);
      return found;
    });
  return { client: target.client, describe, indexes };
});

const none = { workspaceId: 3n, name: null, from: null, ids: [] };
const fixed = "SELECT id, name, created_at FROM events WHERE workspace_id = 3";
const cases: [string, Record<string, Value>, string][] = [
  ["no filter", none, ""],
  ["name", { ...none, name: "n7" }, " AND name = 'n7'"],
  [
    "from",
    { ...none, from: "2026-04-20T00:00:00Z" },
    " AND created_at >= '2026-04-20 00:00:00'",
  ],
  ["ids", { ...none, ids: [63n, 3n] }, " AND id IN (63, 3)"],
  [
    "every filter",
    { ...none, name: "n5", from: "2026-01-01T00:00:00Z", ids: [63n, 3n] },
    " AND name = 'n5' AND created_at >= '2026-01-01 00:00:00' AND id IN (63, 3)",
  ],
];

serverTests("Optional filters", (it) => {
  it.effect("return the same rows and use the same indexes as fixed ones", () =>
    Effect.gen(function* () {
      const { client, describe, indexes } = yield* setup;
      const analysis = yield* describe(filters);
      expect(analysis).toEqual({
        kind: "query",
        dynamic: undefined,
        params: {
          workspaceId: "UInt64",
          name: "Nullable(String)",
          from: "Nullable(DateTime)",
          ids: "Array(UInt64)",
        },
        row: {
          id: "UInt64",
          name: "LowCardinality(String)",
          created_at: "DateTime('UTC')",
        },
      });
      const { params } = analysis;
      const optional = imported(filters, params);
      const plans = new Set<string>();
      for (const [label, values, where] of cases) {
        const sql = fixed + where + " ORDER BY id";
        const expected = yield* Effect.promise(() =>
          query(sql, {}).run(client, {}),
        );
        expect(expected.length, label).toBeGreaterThan(0);
        expect(
          yield* Effect.promise(() => optional.run(client, values)),
          label,
        ).toEqual(expected);
        const plan = yield* indexes(sql);
        expect(yield* indexes(filters, params, values), label).toEqual(plan);
        plans.add(JSON.stringify(plan));
      }
      // Each filter narrows the read in its own way.
      expect(plans.size).toBe(cases.length);
    }),
  );

  it.effect("lose the sorting key when wrapped in a function", () =>
    Effect.gen(function* () {
      const { indexes } = yield* setup;
      const params = { name: "Nullable(String)" };
      const unfiltered = yield* indexes(fixed);
      expect(yield* indexes(fixed + " AND name = 'n7'")).not.toEqual(
        unfiltered,
      );
      for (const filter of [
        "name = coalesce({name:Nullable(String)}, name)",
        "ifNull(name = {name:Nullable(String)}, 1)",
        "if({name:Nullable(String)} IS NULL, 1, name = {name:Nullable(String)})",
      ])
        expect(
          yield* indexes(fixed + " AND " + filter, params, { name: "n7" }),
          filter,
        ).toEqual(unfiltered);
    }),
  );

  it.effect("need every value, and find missing ones with a flag", () =>
    Effect.gen(function* () {
      const { client, describe } = yield* setup;
      const { params } = yield* describe(filters);
      const { name: _, ...incomplete } = none;
      yield* Effect.promise(() =>
        expect(
          imported(filters, params).run(client, incomplete),
        ).rejects.toBeInstanceOf(InvalidParameter),
      );
      const flagged = yield* describe(missing);
      const countries = (country: string | null, countryMissing: boolean) =>
        Effect.promise(async () => {
          const rows = await imported(missing, flagged.params).run(client, {
            country,
            countryMissing,
          });
          return Map.groupBy(rows, (r) => r.country);
        });
      expect([...(yield* countries(null, false)).keys()]).toEqual([null, "GB"]);
      expect([...(yield* countries("GB", false)).keys()]).toEqual(["GB"]);
      expect([...(yield* countries(null, true)).keys()]).toEqual([null]);
    }),
  );
});
