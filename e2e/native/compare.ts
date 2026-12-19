import { expect } from "vitest";
import { isDeepStrictEqual } from "node:util";
import type { cases } from "./corpus.ts";

type Row = Record<string, unknown>;
type Fixture = (typeof cases)[number];

// Convert only the native reference. Actual values retain their exact JS type,
// including bigint, Uint8Array, null, decimal scale and unmodified text.
function decode(type: string, value: unknown): unknown {
  if (value === null) return null;
  if (type === "JSON") return new Map(Object.entries(value as Row));
  const wrapper = /^(Nullable|LowCardinality|Array)\((.*)\)$/.exec(type);
  if (wrapper)
    return wrapper[1] === "Array"
      ? (value as unknown[]).map((v) => decode(wrapper[2]!, v))
      : decode(wrapper[2]!, value);
  if (/^U?Int(64|128|256)$/.test(type)) {
    if (typeof value !== "string") throw Error("Expected quoted " + type);
    return BigInt(value);
  }
  if (type === "Float32") return Math.fround(Number(value));
  if (type === "Float64" && value === "inf") return Infinity;
  if (type.startsWith("DateTime")) return String(value).replace(" ", "T") + "Z";
  if (type.startsWith("FixedString"))
    return new TextEncoder().encode(String(value));
  if (type === "Tuple(a UInt64, b Nullable(String))") {
    const pair = value as Row;
    return { ...pair, a: decode("UInt64", pair.a) };
  }
  if (type.startsWith("Map(")) {
    const inner =
      type === "Map(String, Nullable(UInt64))" ? "Nullable(UInt64)" : "String";
    return (value as Row[]).map((entry) => [
      entry.keys,
      decode(inner, entry.values),
    ]);
  }
  return value;
}

export function reference(columns: Fixture["columns"], data: unknown[]) {
  return data.map((row) =>
    Object.fromEntries(
      Object.entries(row as Row).map(([k, v]) => [k, decode(columns[k]!, v)]),
    ),
  );
}
export function compare(
  { order, tieKey }: Pick<Fixture, "order" | "tieKey">,
  actual: readonly Row[],
  expected: Row[],
  stage: string,
) {
  if (order === "ordered") return expect(actual, stage).toStrictEqual(expected);
  if (tieKey)
    expect(
      actual.map((row) => row[tieKey]),
      stage,
    ).toStrictEqual(expected.map((row) => row[tieKey]));
  // Bounded fixtures. Remove each match exactly once, retaining multiplicity.
  const remaining = [...expected];
  for (const row of actual) {
    const i = remaining.findIndex((item) => isDeepStrictEqual(item, row));
    if (i < 0) expect.fail(row, remaining, stage + " unmatched row");
    remaining.splice(i, 1);
  }
  expect(remaining, stage).toStrictEqual([]);
}
