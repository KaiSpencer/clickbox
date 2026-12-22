import { expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import { describe, editorTokens, widening } from "./model.ts";

it.effect("reads the storage clause of a table named engine", () =>
  Effect.gen(function* () {
    const storage =
      "ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192";
    const tokens = yield* editorTokens(
      "CREATE TABLE engine (`id` UInt32, `n` UInt8 DEFAULT 7) " + storage,
    );
    expect(describe(tokens)).toEqual({
      computed: new Set(),
      defaults: new Map([["n", "7"]]),
      storage: "ENGINE = MergeTree ORDER BY id",
    });
  }),
);

it.effect.each([
  ["TTL d", ""],
  ["TTL d;", ""],
  ["TTL d SETTINGS a = 1, b = 'x';", ""],
  ["SETTINGS a = 1 COMMENT 'c';", " COMMENT 'c'"],
  ["TTL d SETTINGS a COMMENT 'c'", " COMMENT 'c'"],
])("leaves what can change in place out of the storage: %s", ([tail, kept]) =>
  Effect.gen(function* () {
    const tokens = yield* editorTokens(
      "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY id " + tail,
    );
    expect(describe(tokens).storage).toBe(
      "ENGINE = MergeTree ORDER BY id" + kept,
    );
  }),
);

test("only widens within the same integer family through 64 bits", () => {
  const families = [
    ["UInt8", "UInt16", "UInt32", "UInt64"],
    ["Int8", "Int16", "Int32", "Int64"],
  ];
  const all = [
    ...families.flat(),
    "UInt128",
    "Int128",
    "Float64",
    "Nullable(UInt8)",
    "String",
    "Decimal(9, 2)",
  ];
  for (const from of all)
    for (const to of all) {
      const allowed = families.some(
        (family) =>
          family.includes(from) && family.indexOf(from) < family.indexOf(to),
      );
      expect(widening(from, to), from + " → " + to).toBe(allowed);
    }
});
