import { classifyMigration } from "@clickbox/core/lexer";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { createdBy, creates, objectOf, shownEngine } from "./objects.ts";

it.effect.each([
  ["CREATE TABLE t (id UInt8) ENGINE = Memory", "table", ""],
  ["CREATE VIEW v AS SELECT 1 AS x", "view", "View"],
  [
    "CREATE MATERIALIZED VIEW m TO t AS SELECT id FROM s",
    "materialized view",
    "MaterializedView",
  ],
  [
    "CREATE DICTIONARY d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 't')) LAYOUT(FLAT()) LIFETIME(0)",
    "dictionary",
    "Dictionary",
  ],
  ["RENAME TABLE t TO u", undefined, undefined],
  ["DROP VIEW v", undefined, undefined],
  ["INSERT INTO t VALUES (1)", undefined, undefined],
] as const)("knows what %s creates", ([sql, object, engine]) =>
  Effect.gen(function* () {
    const step = yield* classifyMigration(sql);
    expect(createdBy(step.kind)).toBe(object);
    expect(creates(step)).toBe(object !== undefined);
    for (const other of [
      "table",
      "view",
      "materialized view",
      "dictionary",
    ] as const)
      expect(creates(step, other)).toBe(other === object);
    if (engine !== undefined) expect(objectOf(engine)).toBe(object);
  }),
);

it("messages never show the engine that only Clickbox knows", () => {
  expect(shownEngine("StoredView")).toBe("MaterializedView");
  expect(shownEngine("Memory")).toBe("Memory");
});
