import { expect, test } from "vitest";
import { intervals, params, type Spec } from "./ranges.ts";
const spec: Spec = {
  version: 2,
  source: "src",
  destination: "dst",
  strategy: "partition",
  range: { type: "Date", column: "day", from: "2023-12-31", to: "2024-03-02" },
};
test("clips calendar partitions and covers leap day once", () => {
  const { batches } = intervals(spec, "toYYYYMM");
  expect(batches.map((b) => [b.from, b.to, b.partition])).toEqual([
    ["2023-12-31", "2024-01-01", "202312"],
    ["2024-01-01", "2024-02-01", "202401"],
    ["2024-02-01", "2024-03-01", "202402"],
    ["2024-03-01", "2024-03-02", "202403"],
  ]);
  expect(intervals(spec, "Date").batches).toHaveLength(62);
});
test("normalizes offsets before aligning UTC days and binds epoch seconds", () => {
  const { batches } = intervals(
    {
      ...spec,
      range: {
        column: "ts",
        type: "DateTime",
        from: "2024-03-01T01:00:00+02:00",
        to: "2024-03-01T01:00:00Z",
      },
    },
    "toDate",
  );
  expect(batches).toHaveLength(2);
  expect(batches[0]?.to).toBe("2024-03-01T00:00:00Z");
  expect(params("DateTime", batches[0]!).from).toBe(
    String(Date.parse("2024-02-29T23:00:00Z") / 1000),
  );
});
test("rejects invalid calendars, ambiguous instants and unbounded work", () => {
  for (const from of [
    "2024-02-30",
    "2024-01-01T00:00:00",
    "2024-01-01T00:00:00.001Z",
  ])
    expect(() =>
      intervals(
        {
          ...spec,
          range: {
            column: "ts",
            type: from.length === 10 ? "Date" : "DateTime",
            from,
            to: from.length === 10 ? "2024-04-01" : "2024-04-01T00:00:00Z",
          },
        },
        "toDate",
      ),
    ).toThrow();
  expect(() =>
    intervals(
      {
        ...spec,
        range: {
          column: "day",
          type: "Date",
          from: "1970-01-01",
          to: "2025-01-01",
        },
      },
      "Date",
    ),
  ).toThrow(/10,000/);
});
test("fixed windows clip the last interval and reject inappropriate sizes and workers", () => {
  const fixed = {
    ...spec,
    strategy: "range",
    batchSize: { unit: "day", count: 7 },
  } as const;
  expect(intervals(fixed).batches.at(-1)).toEqual({
    from: "2024-02-25",
    to: "2024-03-02",
  });
  for (const concurrency of [0, 9, 1.5])
    expect(() => intervals({ ...fixed, concurrency })).toThrow(/Concurrency/);
  expect(() => intervals({ ...fixed, batchSize: 3 })).toThrow(/batchSize/);
  expect(() => intervals(spec)).toThrow(/calendar key/);
});
