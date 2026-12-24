import * as NodeServices from "@effect/platform-node/NodeServices";
import { classifyMigration } from "@clickbox/core/lexer";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { views } from "../test/statements/index.ts";
import { creationOrder } from "./order.ts";

const order = (definitions: readonly (readonly [string, string])[]) =>
  creationOrder(definitions, ([name, sql]) => ({
    name,
    sql,
    kind: sql.startsWith("CREATE MATERIALIZED VIEW")
      ? sql.includes(" TO ")
        ? ("materialized view" as const)
        : ("stored view" as const)
      : sql.startsWith("CREATE VIEW")
        ? ("view" as const)
        : sql.startsWith("CREATE DICTIONARY")
          ? ("dictionary" as const)
          : ("table" as const),
  })).pipe(Effect.map((sorted) => sorted.map(([name]) => name)));
const table = (name: string, columns = "id UInt8") =>
  [
    name,
    `CREATE TABLE ${name} (${columns}) ENGINE = MergeTree ORDER BY id`,
  ] as const;
const view = (name: string, query: string) =>
  [name, `CREATE VIEW ${name} AS ${query}`] as const;

it.effect("tables come before materialized views and keep their order", () =>
  Effect.gen(function* () {
    expect(
      yield* order([
        ["a", "CREATE MATERIALIZED VIEW a TO z AS SELECT id FROM y"],
        table("z"),
        ["b", "CREATE MATERIALIZED VIEW b TO y AS SELECT id FROM x"],
        table("y"),
        table("x"),
      ]),
    ).toEqual(["z", "y", "x", "a", "b"]);
  }),
);

it.effect("a view that keeps its rows comes after tables, before readers", () =>
  Effect.gen(function* () {
    expect(
      yield* order([
        view("a", "SELECT id FROM m"),
        [
          "m",
          "CREATE MATERIALIZED VIEW m (id UInt8) ENGINE = MergeTree ORDER BY id AS SELECT id FROM z",
        ],
        table("z"),
      ]),
    ).toEqual(["z", "m", "a"]);
  }),
);

it.effect("tables and dictionaries come after what they use", () =>
  Effect.gen(function* () {
    const dictionary = (name: string, source: string) =>
      [
        name,
        `CREATE DICTIONARY ${name} (id UInt64, x String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE '${source}')) LAYOUT(FLAT()) LIFETIME(1)`,
      ] as const;
    const using = (name: string, used: string) =>
      table(name, `id UInt8, x String DEFAULT dictGet('${used}', 'x', id)`);
    const plain = [table("z"), table("y"), table("c")];
    const objects = [
      view("v", "SELECT dictGet('d', 'x', id) FROM a"),
      using("a", "d"),
      ...plain,
      dictionary("e", "a"),
      dictionary("d", "c"),
    ];
    expect(yield* order(objects)).toEqual(["c", "d", "a", "z", "y", "e", "v"]);
    // Without a dictionary, no table moves.
    expect(yield* order([using("a", "d"), ...plain])).toEqual([
      "a",
      "z",
      "y",
      "c",
    ]);
    // Replay reports a cycle. No object is lost.
    expect(
      (yield* order([using("a", "d"), dictionary("d", "a")])).toSorted(),
    ).toEqual(["a", "d"]);
  }),
);

it.effect("an object comes after those that it reads", () =>
  Effect.gen(function* () {
    expect(
      yield* order([
        view("a", "SELECT * FROM b INNER JOIN d USING id"),
        view("b", "SELECT id FROM c WHERE id IN e"),
        view("c", "SELECT id FROM t"),
        view("d", "SELECT id FROM (SELECT id FROM t)"),
        view("e", "SELECT id FROM t"),
        table("t"),
      ]),
    ).toEqual(["t", "c", "e", "b", "d", "a"]);
  }),
);

it.effect("an object that moves up brings what it reads", () =>
  Effect.gen(function* () {
    expect(
      yield* order([
        view("a", "SELECT * FROM c"),
        view("b", "SELECT 1 AS id"),
        view("c", "SELECT * FROM b"),
      ]),
    ).toEqual(["b", "c", "a"]);
  }),
);

it.effect("only a view that is read moves, not a column or an alias", () =>
  Effect.gen(function* () {
    const objects = [
      view("a", "WITH c AS (SELECT 1 AS d) SELECT d, 'e' FROM c"),
      view("b", "SELECT * FROM `\\x65`"),
      view("c", "SELECT 1 AS id"),
      view("d", "SELECT 1 AS id"),
      view("e", "SELECT 1 AS id"),
    ];
    expect(yield* order(objects)).toEqual(["a", "e", "b", "c", "d"]);
  }),
);

// WITH gives the name to a list, so IN does not read the view a. Following it
// would create a before b, which a reads.
it.effect("a list from WITH after IN is no view", () =>
  Effect.gen(function* () {
    const a = view("a", "SELECT x AS id FROM b");
    for (const query of [
      "WITH [1, 2] AS a SELECT 1 IN a AS x",
      "WITH [1, 2] AS a SELECT x FROM (SELECT 1 IN (a) AS x)",
      "WITH [1, 2] AS a, c AS (SELECT 1 IN a AS x) SELECT x FROM c",
      "WITH [1, 2] AS a SELECT 1 AS x UNION ALL SELECT 1 IN a",
    ])
      expect(yield* order([a, view("b", query)])).toEqual(["b", "a"]);
  }),
);

// ClickHouse reads a table for each of these.
it.effect("other names after IN are views", () =>
  Effect.gen(function* () {
    for (const query of [
      "SELECT [1, 2] AS b, 1 IN b AS x",
      "WITH c AS (SELECT 1 IN b AS x), [1, 2] AS b SELECT x FROM c",
      "SELECT (WITH [1, 2] AS b SELECT 1 IN b) AS x, 1 IN b AS y",
      "WITH [1, 2] AS b SELECT x FROM b",
    ])
      expect(
        yield* order([view("a", query), view("b", "SELECT 1 AS x")]),
      ).toEqual(["b", "a"]);
  }),
);

it.effect("a cycle or a definition that does not parse loses no object", () =>
  Effect.gen(function* () {
    expect(
      (yield* order([
        view("a", "SELECT * FROM b"),
        view("b", "SELECT * FROM a"),
        view("c", "SELECT FROM d WHERE ("),
        view("d", "SELECT * FROM d"),
      ])).toSorted(),
    ).toEqual(["a", "b", "c", "d"]);
  }),
);

// Existing baselines and approved plans have these in the given order.
it.effect("DEPENDS ON does not move a materialized view", () =>
  Effect.gen(function* () {
    const objects = [
      table("s"),
      table("x"),
      [
        "a",
        "CREATE MATERIALIZED VIEW a REFRESH EVERY 1 SECOND DEPENDS ON b APPEND TO x AS SELECT id FROM s",
      ],
      [
        "b",
        "CREATE MATERIALIZED VIEW b REFRESH EVERY 1 SECOND APPEND TO x AS SELECT id FROM s",
      ],
    ] as const;
    expect(yield* order(objects)).toEqual(["s", "x", "a", "b"]);
  }),
);

// What Clickbox accepted before other objects could depend on each other.
it.effect("real tables and views stay in the order they always had", () =>
  Effect.gen(function* () {
    let checked = 0;
    for (const { sql } of yield* views) {
      const steps = yield* Effect.forEach(sql, (text) =>
        classifyMigration(text).pipe(Effect.map((step) => ({ text, step }))),
      );
      const created = steps
        .filter(({ step }) => step.kind === "create" || step.kind === "view")
        .sort((a, b) => (a.step.target < b.step.target ? -1 : 1));
      const sorted = yield* creationOrder(created, ({ text, step }) => ({
        name: step.target,
        sql: text,
        kind:
          step.kind === "view"
            ? ("materialized view" as const)
            : ("table" as const),
      }));
      expect(sorted).toEqual(
        created.toSorted(
          (a, b) =>
            Number(a.step.kind === "view") - Number(b.step.kind === "view"),
        ),
      );
      checked += created.length;
    }
    expect(checked).toBeGreaterThan(50);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("views that keep their own rows come after what they read", () =>
  Effect.gen(function* () {
    const stored = (name: string, from: string) =>
      [
        name,
        `CREATE MATERIALIZED VIEW ${name} (id UInt8) ENGINE = MergeTree ORDER BY id AS SELECT id FROM ${from}`,
      ] as const;
    expect(
      yield* order([
        stored("a", "z"),
        ["b", "CREATE MATERIALIZED VIEW b TO t AS SELECT id FROM z"],
        view("c", "SELECT id FROM z"),
        stored("d", "e"),
        view("e", "SELECT id FROM t"),
        stored("z", "t"),
        table("t"),
      ]),
    ).toEqual(["t", "z", "a", "e", "d", "c", "b"]);
  }),
);
