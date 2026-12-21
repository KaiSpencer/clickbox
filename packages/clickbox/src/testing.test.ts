import { expect, it } from "vitest";
import { compareResults, assertEquivalent } from "./testing/results.ts";

it("compares decoded values losslessly with multiset semantics", () => {
  const a = {
    k: 2n ** 64n - 1n,
    v: [null, "1.000000000000001", new Uint8Array([0, 255])],
  };
  const b = { k: a.k - 1n, v: [NaN, Infinity, -0] };
  assertEquivalent([a, b], [b, { v: a.v, k: a.k }]);
  expect(compareResults([a, b], [b, a], { ordered: true }).equal).toBe(false);
  const diff = compareResults([a, a, b], [b, a, b], { key: ["k"] });
  expect(diff.duplicateKeys).toHaveLength(2);
  expect(diff.missing).toEqual([b]);
  expect(diff.unexpected).toEqual([a]);
  expect(() => assertEquivalent([a], [b])).toThrow(/1 missing rows/);
  expect(compareResults([{ x: null }], [{ x: "" }]).equal).toBe(false);
  expect(compareResults([{ x: 1n }], [{ x: "1n" }]).equal).toBe(false);
});
it("identifies differing fields by composite key", () => {
  const row = { id: 1, region: "GB", n: 42n };
  const diff = compareResults([row], [{ ...row, n: 43n }], {
    key: ["id", "region"],
  });
  expect(diff.changed).toEqual([
    { key: { id: 1, region: "GB" }, column: "n", expected: 43n, actual: 42n },
  ]);
  expect(() => compareResults([row], [], { key: ["typo"] })).toThrow(/typo/);
  expect(() =>
    compareResults([row], [], { key: ["id"], ordered: true }),
  ).toThrow(/ordered/);
});

it("reports the same keyed differences when the server reorders rows", () => {
  const rows = [
    { id: 2, n: 11 },
    { id: 1, n: 9 },
  ];
  const expected = rows.map(({ id }) => ({ id, n: 10 }));
  const options = { key: ["id"] };
  expect(compareResults(rows, expected, options)).toEqual(
    compareResults(rows.toReversed(), expected.toReversed(), options),
  );
});
