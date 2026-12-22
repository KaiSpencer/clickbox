import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { parseSql } from "@clickbox/core/parser";
import { reads, sources } from "./explain.ts";

it.effect("finds everything that ClickHouse would run to plan a query", () =>
  Effect.gen(function* () {
    const runs = (sql: string) =>
      parseSql(sql).pipe(Effect.map((tree) => sources(tree).runs));
    for (const sql of [
      "SELECT (SELECT max(id) FROM a)",
      "WITH (SELECT max(id) FROM a) AS s SELECT s",
      "SELECT 1 FROM a WHERE EXISTS (SELECT 1 FROM b)",
      "SELECT 1 FROM a WHERE id IN (SELECT id FROM b)",
      "SELECT 1 FROM a WHERE id GLOBAL NOT IN (SELECT id FROM b)",
      "SELECT 1 FROM a WHERE id IN b",
      "SELECT 1 FROM a WHERE in(id, x.b)",
      "WITH b AS (SELECT 1) SELECT 1 FROM a WHERE id IN b",
      "SELECT 1 FROM (SELECT 1 FROM a WHERE id = (SELECT 1))",
      "WITH c AS (SELECT (SELECT 1)) SELECT * FROM c",
      "SELECT 1 FROM a UNION ALL SELECT 1 FROM a WHERE id IN (SELECT 1)",
      "SELECT 1 FROM a JOIN b ON a.id = b.id AND b.id = (SELECT 1)",
      "SELECT 1 FROM a ORDER BY id LIMIT (SELECT 1)",
    ])
      expect(yield* runs(sql), sql).toBeDefined();
    for (const sql of [
      "SELECT 1 FROM a WHERE id IN (1, 2) AND x IN {x:Array(String)}",
      "WITH c AS (SELECT id FROM a) SELECT * FROM c JOIN (SELECT 1 AS id) USING id",
      "SELECT 1 FROM a UNION ALL SELECT 2 FROM b",
    ])
      expect(yield* runs(sql), sql).toBeUndefined();
  }),
);

it.effect("lists the tables that a statement names", () =>
  Effect.gen(function* () {
    const { tables, queries } = sources(
      yield* parseSql(
        "WITH c AS (SELECT * FROM x.`we.ird`) SELECT * FROM c JOIN a USING id JOIN a AS b USING id",
      ),
    );
    expect(tables).toEqual([
      { database: "x", name: "we.ird" },
      { database: "", name: "c" },
      { database: "", name: "a" },
    ]);
    expect([...queries]).toEqual(["c"]);
  }),
);

const index = (Type: string, initial: number, selected: number) => ({
  Type,
  Condition: "true",
  "Initial Parts": 2,
  "Selected Parts": 1,
  "Initial Granules": initial,
  "Selected Granules": selected,
});
const read = (Description: string, Indexes?: unknown) => ({
  "Node Type": "ReadFromMergeTree",
  Description,
  ...(Indexes ? { Indexes } : {}),
});

it("counts from the first index to the last", () => {
  const plan = [
    {
      Plan: {
        "Node Type": "Union",
        Plans: [
          read("db.a", [index("Min-Max", 100, 50), index("PrimaryKey", 50, 3)]),
          read("db.a"),
          read("by_name", [index("PrimaryKey", 9, 1)]),
        ],
      },
    },
  ];
  const one = new Map([
    ["db.a", "a"],
    ["db.b", "b"],
  ]);
  expect(reads(plan, one)).toMatchObject([
    {
      table: "a",
      projection: null,
      parts: { selected: 1, total: 2 },
      granules: { selected: 3, total: 100 },
    },
    { table: "a", parts: null, granules: null, indexes: [] },
    // The only table without a read of its own.
    { table: "b", projection: "by_name", granules: { selected: 1, total: 9 } },
  ]);
  const two = new Map([...one, ["db.c", "c"]]);
  expect(reads(plan, two)?.[2]).toMatchObject({
    table: null,
    projection: "by_name",
  });
  // Never report a read whose counts are not understood as one without them.
  expect(reads(read("db.a", [{ Type: "PrimaryKey" }]), one)).toBeUndefined();
});
