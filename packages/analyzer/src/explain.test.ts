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

it.effect("finds functions that APPLY calls by name", () =>
  Effect.gen(function* () {
    for (const sql of [
      "SELECT * APPLY(f) FROM a",
      "SELECT a.* APPLY f(1) FROM a",
      "SELECT * FROM (SELECT COLUMNS('x') APPLY(f) FROM a)",
    ])
      expect([...sources(yield* parseSql(sql)).applied], sql).toEqual(["f"]);
  }),
);

it.effect("tells tables from the WITH queries that hide them", () =>
  Effect.gen(function* () {
    const found = (sql: string) =>
      parseSql(sql).pipe(
        Effect.map((tree) =>
          sources(tree).tables.map((t) => [t.database, t.name, t.query]),
        ),
      );
    // Each of these was checked against what ClickHouse reads.
    for (const [sql, expected] of [
      [
        "WITH c AS (SELECT * FROM x.`we.ird`) SELECT * FROM c JOIN a USING id JOIN a AS b USING id",
        [
          ["x", "we.ird", false],
          ["", "c", true],
          ["", "a", false],
        ],
      ],
      ["WITH b AS (SELECT * FROM b) SELECT * FROM b", [["", "b", false]]],
      [
        "WITH RECURSIVE b AS (SELECT 1 AS n UNION ALL SELECT n FROM b) SELECT * FROM b",
        [["", "b", true]],
      ],
      ["WITH b AS (SELECT 1) SELECT * FROM x.b", [["x", "b", false]]],
      [
        "WITH a AS (SELECT * FROM b), b AS (SELECT 5) SELECT * FROM a",
        [
          ["", "b", true],
          ["", "a", true],
        ],
      ],
      [
        "WITH b AS (SELECT 1) SELECT * FROM b UNION ALL SELECT * FROM b",
        [["", "b", true]],
      ],
      [
        "SELECT * FROM (WITH b AS (SELECT 1) SELECT * FROM b) UNION ALL SELECT * FROM b",
        [["", "b", false]],
      ],
      [
        "WITH b AS (SELECT 1) SELECT * FROM (SELECT * FROM b)",
        [["", "b", true]],
      ],
    ] as const)
      expect(yield* found(sql), sql).toEqual(expected);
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
  const names = new Map([
    ["db.a", "a"],
    ["db.b", "b"],
  ]);
  const found = [
    {
      table: "a",
      projection: null,
      parts: { selected: 1, total: 2 },
      granules: { selected: 3, total: 100 },
    },
    { table: "a", parts: null, granules: null, indexes: [] },
  ];
  // The plan does not say which table a projection belongs to.
  expect(reads(plan, names)).toMatchObject({
    reads: [
      ...found,
      {
        table: null,
        projection: "by_name",
        granules: { selected: 1, total: 9 },
      },
    ],
  });
  expect(reads(plan, names, new Map([["by_name", "b"]]))).toMatchObject({
    reads: [...found, { table: "b", projection: "by_name" }],
  });
});

it("fails on a plan that it does not understand", () => {
  const names = new Map([["db.a", "a"]]);
  for (const [plan, unknown] of [
    [read("db.a", [{ Type: "PrimaryKey" }]), "ReadFromMergeTree"],
    [{ "Node Type": "ReadFromRecursiveCTEStep" }, "ReadFromRecursiveCTEStep"],
    [{ "Node Type": "ReadFromMerge", Plans: [read("db.a")] }, "ReadFromMerge"],
    [{ "Node Type": "SomethingNew" }, "SomethingNew"],
    [{ "Node Type": "SomethingNew", Plans: [] }, "SomethingNew"],
    [[], "no steps"],
  ] as const)
    expect(reads(plan, names)).toEqual({ unknown });
  expect(
    reads(
      { "Node Type": "Filter", Plans: [{ "Node Type": "ReadNothing" }] },
      names,
    ),
  ).toEqual({ reads: [] });
});
