import { expect, test } from "vitest";
import { stats } from "./metrics.ts";

test("percentiles require at least one sample", () => {
  expect(() => stats([])).toThrow("Expected at least one sample");
  expect(stats([4])).toEqual({ p50: 4, p95: 4 });
});
