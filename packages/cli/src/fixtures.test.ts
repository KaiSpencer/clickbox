import { expect, test } from "vitest";
import { inserts } from "./fixtures.ts";

const from = (source: string, rows = 1000) =>
  inserts({ table: "events", source, rows });

test("splits a SELECT with a size into five inserts that cover every row", () => {
  const source = "SELECT number FROM numbers({offset:UInt64}, {size:UInt64})";
  const sql = "INSERT INTO events " + source;
  expect(from(source, 12)).toEqual([
    { sql, batch: { offset: 0, size: 3 } },
    { sql, batch: { offset: 3, size: 3 } },
    { sql, batch: { offset: 6, size: 3 } },
    { sql, batch: { offset: 9, size: 3 } },
  ]);
  expect(from(source)).toHaveLength(5);
  expect(from(source, 1)).toEqual([{ sql, batch: { offset: 0, size: 1 } }]);
});

test("runs a whole INSERT as it is, even after comments", () => {
  for (const source of [
    "INSERT INTO events VALUES (1)",
    "-- Two people\n/* and\nmore */ insert into events VALUES (1)",
  ])
    expect(from(source)).toEqual([{ sql: source }]);
  expect(from("-- INSERT nothing\nSELECT 1")).toEqual([
    { sql: "INSERT INTO events -- INSERT nothing\nSELECT 1" },
  ]);
});
