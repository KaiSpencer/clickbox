import { expect, test } from "@effect/vitest";
import { widening } from "./model.ts";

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
