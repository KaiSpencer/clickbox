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

type Index = {
  Type: string;
  Name?: string;
  Keys?: string[];
  "Initial Granules": number;
  "Selected Granules": number;
  "Initial Parts": number;
  "Selected Parts": number;
};
const setup = Effect.gen(function* () {
  const target = yield* database;
  yield* target.seed([
    // Only the skipping index can skip rows by action.
    `CREATE TABLE activity (
      workspace_id UInt64, user_id UInt64, occurred_at DateTime('UTC'),
      action LowCardinality(String),
      INDEX by_action action TYPE set(100) GRANULARITY 1
    ) ENGINE = MergeTree PARTITION BY toYYYYMM(occurred_at)
    ORDER BY (workspace_id, user_id, occurred_at)
    SETTINGS index_granularity = 64`,
    `INSERT INTO activity SELECT number % 4, intDiv(number, 4) % 10,
      toDateTime('2026-01-01 00:00:00', 'UTC') + number * 600,
      'a' || toString(intDiv(number, 2000))
    FROM numbers(20000)`,
    "OPTIMIZE TABLE activity FINAL",
    `CREATE TABLE tags (
      workspace_id UInt64, tag LowCardinality(String), id UInt64
    ) ENGINE = MergeTree ORDER BY (workspace_id, tag, id)
    SETTINGS index_granularity = 64`,
    `INSERT INTO tags SELECT number % 4, 't' || toString(intDiv(number, 2000)),
      number FROM numbers(20000)`,
    `CREATE TABLE events (workspace_id UInt64, id UInt64, country Nullable(String))
    ENGINE = MergeTree ORDER BY (workspace_id, id)`,
    "INSERT INTO events VALUES (3, 1, NULL), (3, 2, 'GB'), (3, 3, 'FR'), (3, 4, NULL), (4, 5, NULL)",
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
      const found: Index[] = [];
      JSON.parse(rows.map((r) => r.explain).join("\n"), (key, value) => {
        if (key === "Indexes") found.push(...value);
        return key === "Search Algorithm" ? undefined : value;
      });
      expect(found.length).toBeGreaterThan(0);
      return found;
    });
  return { client: target.client, describe, indexes };
});

// What ClickHouse skipped granules with: sorting key columns, skipping indexes
// by name, and "month" for whole partitions. Other stages, such as Statistics,
// also skip data and must not count as one of these.
const skipping = (plan: readonly Index[]) =>
  plan
    .filter((i) => i["Selected Granules"] < i["Initial Granules"])
    .flatMap((i) => {
      if (i.Type === "Skip") return [i.Name];
      if (i.Type === "PrimaryKey") return i.Keys;
      return /^(Min-?Max|Partition)$/i.test(i.Type) &&
        i["Selected Parts"] < i["Initial Parts"]
        ? ["month"]
        : [];
    });

const none = { workspaceId: 3n, userId: null, from: null, actions: [] };
const fixed =
  "SELECT user_id, occurred_at, action FROM activity WHERE workspace_id = 3";
// The last item names what must skip granules, so the comparison cannot pass
// because neither query uses an index.
const cases: [string, Record<string, Value>, string, string[]][] = [
  ["no filter", none, "", ["workspace_id"]],
  ["userId", { ...none, userId: 7n }, " AND user_id = 7", ["user_id"]],
  [
    "from",
    { ...none, from: "2026-04-20T00:00:00Z" },
    " AND occurred_at >= '2026-04-20 00:00:00'",
    ["month", "occurred_at"],
  ],
  [
    "actions",
    { ...none, actions: ["a2", "a3"] },
    " AND action IN ('a2', 'a3')",
    ["by_action"],
  ],
  [
    "every filter",
    { ...none, userId: 5n, from: "2026-02-01T00:00:00Z", actions: ["a3"] },
    " AND user_id = 5 AND occurred_at >= '2026-02-01 00:00:00' AND action IN ('a3')",
    ["month", "user_id", "occurred_at", "by_action"],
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
          userId: "Nullable(UInt64)",
          from: "Nullable(DateTime)",
          actions: "Array(String)",
        },
        row: {
          user_id: "UInt64",
          occurred_at: "DateTime('UTC')",
          action: "LowCardinality(String)",
        },
      });
      const { params } = analysis;
      const optional = imported(filters, params);
      for (const [label, values, where, used] of cases) {
        const sql = fixed + where + " ORDER BY occurred_at DESC";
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
        expect(skipping(plan), label).toEqual(expect.arrayContaining(used));
      }
    }),
  );

  // If ClickHouse learns to use the key here, relax the warning in the docs.
  it.effect("lose the sorting key in the forms the docs warn about", () =>
    Effect.gen(function* () {
      const { indexes } = yield* setup;
      const base = "SELECT * FROM tags WHERE workspace_id = 3 AND ";
      const id = "{id:Nullable(UInt64)}";
      const tag = "{tag:Nullable(String)}";
      const params = { id: "Nullable(UInt64)", tag: "Nullable(String)" };
      const used = (filter: string, key: "id" | "tag") =>
        indexes(
          base + filter,
          { [key]: params[key] },
          {
            [key]: key === "id" ? 7n : "t7",
          },
        ).pipe(Effect.map(skipping));
      expect(yield* used(`(${id} IS NULL OR id = ${id})`, "id")).toContain(
        "id",
      );
      expect(yield* used(`(${tag} IS NULL OR tag = ${tag})`, "tag")).toContain(
        "tag",
      );
      for (const [filter, key] of [
        [`id = coalesce(${id}, id)`, "id"],
        [`ifNull(id = ${id}, 1)`, "id"],
        [`if(${tag} IS NULL, 1, tag = ${tag})`, "tag"],
      ] as const)
        expect(yield* used(filter, key), filter).toEqual(["workspace_id"]);
    }),
  );

  it.effect("need every value, and find missing ones with a flag", () =>
    Effect.gen(function* () {
      const { client, describe } = yield* setup;
      const { params } = yield* describe(filters);
      const { userId: _, ...incomplete } = none;
      yield* Effect.promise(() =>
        expect(
          imported(filters, params).run(client, incomplete),
        ).rejects.toBeInstanceOf(InvalidParameter),
      );
      const flagged = yield* describe(missing);
      const ids = (country: string | null, countryMissing: boolean) =>
        Effect.promise(async () => {
          const values = { workspaceId: 3n, country, countryMissing };
          const rows = await imported(missing, flagged.params).run(
            client,
            values,
          );
          return rows.map((r) => r.id);
        });
      expect(yield* ids(null, false)).toEqual([1n, 2n, 3n, 4n]);
      expect(yield* ids("GB", false)).toEqual([2n]);
      expect(yield* ids(null, true)).toEqual([1n, 4n]);
    }),
  );
});
