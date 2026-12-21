import { expect, test } from "vitest";
import { warning } from "./server-version.ts";
import range from "../../../compatibility.json" with { type: "json" };
import { series } from "../../../scripts/server-series.ts";

test("classifies numeric release series and ignores build suffixes", () => {
  expect(series("26.9")).toBeLessThan(series("26.10")!);
  expect(series("26.12")! + 1).toBe(series("27.1"));
  for (const release of [range.minimum, range.reference, range.testedThrough]) {
    expect(warning(release + ".2.9-cloud")).toBeUndefined();
    expect(warning(release + ".2.9 (official build)")).toBeUndefined();
  }
  for (const version of ["21.1.1", "99.12.9"])
    expect(warning(version)).toContain("Continuing");
  for (const version of ["custom", "26.13", "26.0", "26.3invalid"])
    expect(warning(version)).toContain("Could not identify");
});
