import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { inserts } from "./fixtures.ts";

const from = (source: string, rows = 1000) =>
  inserts({ table: "events", source, rows });

it.effect("splits a query with a size into inserts that cover every row", () =>
  Effect.gen(function* () {
    const source = "SELECT number FROM numbers({offset:UInt64}, {size:UInt64})";
    const sql = "INSERT INTO events " + source;
    expect(yield* from(source, 12)).toEqual([
      { sql, batch: { offset: 0, size: 3 } },
      { sql, batch: { offset: 3, size: 3 } },
      { sql, batch: { offset: 6, size: 3 } },
      { sql, batch: { offset: 9, size: 3 } },
    ]);
    expect(yield* from(source)).toHaveLength(5);
    expect(yield* from(source, 1)).toHaveLength(1);
    // An INSERT can use them too.
    expect((yield* from(sql))[4]).toEqual({
      sql,
      batch: { offset: 800, size: 200 },
    });
  }),
);

it.effect("does not repeat a query that only mentions a size", () =>
  Effect.gen(function* () {
    for (const source of [
      "-- FROM numbers({offset:UInt64}, {size:UInt64})\nSELECT 1",
      "/* {size:UInt64} */ SELECT 1",
      "SELECT '{size:UInt64}'",
    ])
      expect(yield* from(source)).toEqual([
        { sql: "INSERT INTO events " + source },
      ]);
  }),
);

it.effect("runs a whole INSERT as it is, even after comments", () =>
  Effect.gen(function* () {
    for (const source of [
      "INSERT INTO events VALUES (1)",
      "-- Two people\n/* and\nmore */ insert into events VALUES (1)",
      "# One\nINSERT/**/ INTO events VALUES (1)",
    ])
      expect(yield* from(source)).toEqual([{ sql: source }]);
    // A regular expression could take for ever here.
    const many = "/**/".repeat(200) + "SELECT 1";
    expect(yield* from(many)).toEqual([{ sql: "INSERT INTO events " + many }]);
  }),
);
