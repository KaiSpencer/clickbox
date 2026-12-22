import { expect, test } from "vitest";
import { replayBatches } from "./replay.ts";

const add = (column: string, target = "events") => ({
  kind: "addColumn" as const,
  target,
  path: column,
  digest: "test",
  sql: "ALTER TABLE " + target + " ADD COLUMN " + column + ";",
});

test("groups only adjacent plain additions for the same embedded table", () => {
  const a = add("a UInt32");
  const b = add("b String DEFAULT 'none'");
  const pair = [a, b];
  expect(replayBatches(pair)).toEqual([
    {
      ...a,
      sql: "ALTER TABLE events ADD COLUMN a UInt32, ADD COLUMN b String DEFAULT 'none';",
    },
  ]);
  expect(pair[0]?.sql).toBe("ALTER TABLE events ADD COLUMN a UInt32;");
  for (const boundary of [
    add("c UInt32 FIRST"),
    add("c UInt32 AFTER a"),
    add("IF NOT EXISTS c UInt32"),
    add("c UInt32", "archive"),
    add("c UInt32 /* comment */"),
    add("c UInt32 MATERIALIZED a"),
    add("c UInt32 DEFAULT a"),
    add("c String CODEC(ZSTD)"),
    {
      ...a,
      kind: "insert" as const,
      sql: "INSERT INTO events VALUES (1)",
      literalSeed: true,
    },
  ])
    expect(replayBatches([a, boundary, b])).toEqual([a, boundary, b]);
  expect(replayBatches([a, a])).toEqual([a, a]);
});

test("bounds the size of each embedded ALTER", () => {
  const steps = Array.from({ length: 1025 }, (_, i) =>
    add("n" + i + " UInt32"),
  );
  const batches = replayBatches(steps);
  expect(batches.map((s) => s.sql.match(/ADD COLUMN/g)?.length)).toEqual([
    512, 512, 1,
  ]);
});
