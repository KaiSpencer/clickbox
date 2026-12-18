import { expect, test } from "vitest";
import { range } from "./report.ts";

test("converts parser byte offsets to one-based UTF-16 ranges", () => {
  const prefix = "-- é\r\nSELECT 🚀 ";
  const start = Buffer.byteLength(prefix);
  expect(range(prefix + "é", { start, length: 2 })).toEqual({
    start: { line: 2, column: 11 },
    end: { line: 2, column: 12 },
  });
  expect(range("", { start: 0, length: 0 })).toEqual({
    start: { line: 1, column: 1 },
    end: { line: 1, column: 1 },
  });
});
