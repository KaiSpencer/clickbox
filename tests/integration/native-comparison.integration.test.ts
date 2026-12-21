import { expect, test } from "vitest";
import { compare, reference } from "../../e2e/native/compare.ts";

const a = { id: 1n, rank: 1 };
const b = { id: 2n, rank: 1 };
const c = { id: 3n, rank: 2 };
const ordered = { order: "ordered", tieKey: undefined } as const;
const unordered = { order: "unordered", tieKey: undefined } as const;
const ties = { order: "ties", tieKey: "rank" } as const;

test("permits permutations only within the declared ordering policy", () => {
  compare(ties, [b, a, c], [a, b, c], "equal rank");
  compare(unordered, [b, a, a], [a, b, a], "bag");
  expect(() => compare(ordered, [b, a], [a, b], "ordered")).toThrow();
  expect(() => compare(ties, [c, a, b], [a, b, c], "different rank")).toThrow();
  expect(() => compare(unordered, [a, b, b], [a, b, a], "duplicate")).toThrow();
});
test("retains string content, integer width, duplicate keys and binary padding", () => {
  const expected = reference(
    {
      text: "String",
      ts: "String",
      id: "UInt64",
      padded: "FixedString(4)",
      props: "Map(String, Nullable(UInt64))",
    },
    [
      {
        text: "1.2000",
        ts: "2024-01-01T00:00:00Z",
        id: "9007199254740993",
        padded: "ab\0\0",
        props: [
          { keys: "k", values: "1" },
          { keys: "k", values: null },
        ],
      },
    ],
  );
  const row = {
    text: "1.2000",
    ts: "2024-01-01T00:00:00Z",
    id: 9007199254740993n,
    padded: new Uint8Array([97, 98, 0, 0]),
    props: [
      ["k", 1n],
      ["k", null],
    ],
  };
  compare(ordered, [row], expected, "exact");
  for (const change of [
    { text: "1.2" },
    { ts: "2024-01-01 00:00:00" },
    { id: String(row.id) },
    { padded: "ab" },
    { props: [["k", null]] },
  ]) {
    expect(() =>
      compare(unordered, [{ ...row, ...change }], expected, "changed"),
    ).toThrow();
  }
});

test("keeps separate tie groups and compares decoded JSON maps by content", () => {
  const x = {
    rank: 1,
    payload: new Map([
      ["x", 1],
      ["y", 2],
    ]),
  };
  const y = {
    rank: 1,
    payload: new Map([
      ["y", 2],
      ["x", 1],
    ]),
  };
  compare(ties, [x, a, c], [a, y, c], "same group");
  expect(() => compare(ties, [x, c, a], [a, c, y], "separate groups")).toThrow(
    /separate groups/,
  );
  expect(() =>
    compare(
      unordered,
      [x],
      [{ ...x, payload: new Map([["x", 1]]) }],
      "missing field",
    ),
  ).toThrow(/missing field/);
});
