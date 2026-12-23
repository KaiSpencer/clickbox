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
    writes: sql.startsWith("CREATE MATERIALIZED VIEW"),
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

it.effect("only a read moves an object, not a column or text", () =>
  Effect.gen(function* () {
    const objects = [
      table("a", "id UInt8, b String DEFAULT 'c'"),
      view("b", "WITH c AS (SELECT 1 AS d) SELECT d FROM c"),
      table("c"),
      table("d"),
    ];
    expect(yield* order(objects)).toEqual(["a", "b", "c", "d"]);
  }),
);

it.effect("a cycle or a definition that does not parse keeps its place", () =>
  Effect.gen(function* () {
    expect(
      yield* order([
        view("a", "SELECT * FROM b"),
        view("b", "SELECT * FROM a"),
        ["c", "CREATE VIEW c AS SELECT FROM d WHERE ("],
        view("d", "SELECT * FROM d"),
      ]),
    ).toEqual(["b", "a", "c", "d"]);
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
        writes: step.kind === "view",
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
