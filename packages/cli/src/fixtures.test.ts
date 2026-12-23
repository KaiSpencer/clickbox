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
    // Here input is only a name, and not the function.
    for (const named of [
      `WITH input (id) AS (${source}) SELECT id FROM input`,
      `WITH a AS (${source}) SELECT id FROM a input (id)`,
    ])
      expect(yield* from(named)).toHaveLength(5);
    // The function can be part of a query with a size of its own.
    const crossed =
      "SELECT format FROM input('format String') AS i CROSS JOIN numbers({offset:UInt64}, {size:UInt64}) AS n FORMAT CSV\nv";
    const batches = yield* from(crossed, 10);
    expect(batches).toHaveLength(5);
    expect(batches[1]).toMatchObject({
      batch: { offset: 2, size: 2 },
      settings: { input_format_csv_detect_header: "0" },
    });
    expect(yield* from(source, 1)).toHaveLength(1);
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
      "INSERT INTO events FORMAT TSV\nfrom {offset:UInt64}, {size:UInt64}",
      "WITH 1 AS n INSERT INTO events SELECT n",
      "WITH 1 AS n INSERT INTO events SELECT v FROM input('v Int8') FORMAT CSV\n1",
    ])
      expect(yield* from(source)).toMatchObject([{ sql: source }]);
    // A regular expression could take for ever here.
    const many = "/**/".repeat(200) + "SELECT 1";
    expect(yield* from(many)).toEqual([{ sql: "INSERT INTO events " + many }]);
  }),
);

it.effect("reads the table that an INSERT names", () =>
  Effect.gen(function* () {
    for (const [source, target] of [
      ["INSERT INTO events VALUES (1)", ["events"]],
      ["insert into table `events` (id, `a)`) values (1)", ["events"]],
      ['INSERT INTO "dev".events SELECT 1', ["dev", "events"]],
      ["INSERT INTO events (FROM numbers(1) SELECT number)", ["events"]],
      ["INSERT INTO events$old SELECT 1", ["events$old"]],
      ["INSERT INTO dev /* a */ . /* b */ events SELECT 1", ["dev", "events"]],
      ["INSERT INTO events(a, b)VALUES(1, 2)", ["events"]],
      ["INSERT INTO TABLE table SELECT 1", ["table"]],
      ["INSERT INTO TABLE table (id) VALUES (1)", ["table"]],
      ["INSERT INTO dev.{t:Identifier} VALUES (1)", undefined],
      ["INSERT INTO {d:Identifier}.events VALUES (1)", undefined],
      ["WITH 1 AS n INSERT INTO events SELECT n", ["events"]],
      // The parser gives no tree for this number.
      ["INSERT INTO events SELECT 1e20", ["events"]],
      ["WITH 1e20 AS n INSERT INTO events SELECT n", ["events"]],
      [
        "INSERT INTO TABLE `dev` . events (a, b) SELECT 1, 2",
        ["dev", "events"],
      ],
      ["INSERT INTO `ev\\x65nts` SELECT 1", ["events"]],
      ["INSERT INTO events SELECT '{}'::JSON(a Int8)", ["events"]],
      ["INSERT INTO dev.events FORMAT CSV\n1", ["dev", "events"]],
      ["INSERT INTO events (SELECT 1)", ["events"]],
      ["INSERT INTO events (* EXCEPT(b)) SETTINGS a = 1 SELECT 1", ["events"]],
      ["INSERT INTO `dev.events` VALUES (1)", ["dev.events"]],
      ["INSERT INTO events (select, b) VALUES (1, 2)", ["events"]],
      ["INSERT INTO events FROM INFILE 'a.csv' FORMAT CSV", ["events"]],
      // The parser takes VALUES for the name here, and then finds an error.
      ["INSERT INTO table VALUES (1)", ["VALUES"]],
      // An error after the name does not hide it.
      ["INSERT INTO events SELECT 1 FRM numbers(1)", ["events"]],
      ["INSERT INTO dev.events (a b) SELECT 1", ["dev", "events"]],
      ["INSERT INTO dev.{t:Identifier} SELECT 1 FRM a", undefined],
      ["INSERT INTO FUNCTION file('a.csv') SELECT 1 FRM a", undefined],
      ["INSERT INTO FUNCTION file('a.csv') SELECT 1", undefined],
      ["INSERT INTO TABLE FUNCTION null('a Int8') VALUES (1)", undefined],
      ["INSERT INTO {t:Identifier} VALUES (1)", undefined],
      ["INSERT INTO `a\\`b` VALUES (1)", ["a`b"]],
      ["INSERT INTO", undefined],
    ] as const) {
      const [insert] = yield* from(source);
      expect(insert && "sql" in insert && insert.target, source).toEqual(
        target,
      );
    }
  }),
);

it.effect("looks for no header in the rows of an INSERT", () =>
  Effect.gen(function* () {
    const settings = Effect.fn(function* (source: string) {
      const [insert] = yield* from(source);
      return insert && "sql" in insert ? insert.settings : undefined;
    });
    const csv = { input_format_csv_detect_header: "0" };
    const tsv = { input_format_tsv_detect_header: "0" };
    const custom = { input_format_custom_detect_header: "0" };
    // Only for the format of the rows, as the query can read others.
    for (const [source, expected] of [
      ["INSERT INTO events FORMAT CSV\nv\nhello", csv],
      ["INSERT INTO events FORMAT csv\nv\nhello", csv],
      ["INSERT INTO events FORMAT `C\\x53V`\nv\nhello", csv],
      ["INSERT INTO events FORMAT TabSeparated\nv\nhello", tsv],
      ["INSERT INTO events FORMAT TSVRaw\nv\nhello", tsv],
      ["INSERT INTO events FORMAT Raw\nv\nhello", tsv],
      ["INSERT INTO events FORMAT CustomSeparated\nv\nhello", custom],
      ["INSERT INTO events FORMAT CustomSeparatedIgnoreSpaces\nv", custom],
      ["INSERT INTO events (select) FORMAT CSV\nselect\nhello", csv],
      ["INSERT INTO events SELECT v FROM input('v String') FORMAT CSV\nv", csv],
      [
        "INSERT INTO events SELECT v FROM \"input\"('v String') FORMAT CSV\nv",
        csv,
      ],
      [
        "INSERT INTO events SELECT v FROM input('v String') AS i FORMAT CSV\nv",
        csv,
      ],
      [
        "INSERT INTO events SELECT v FROM `i\\x6eput`('v String') FORMAT CSV\nv",
        csv,
      ],
      [
        "INSERT INTO events SELECT 1e20, v FROM input('v String') FORMAT CSV\nv",
        csv,
      ],
      // These rows are not SQL either.
      ["SELECT v FROM input('v String') FORMAT `TSV`\n{size:UInt64}", tsv],
      ["SELECT v FROM input('v String') FORMAT TSV\n{size:UInt64}", tsv],
      [
        "INSERT INTO events (v) SETTINGS async_insert = 0 FORMAT TSV\nv\n'",
        tsv,
      ],
    ] as const)
      expect(yield* settings(source), source).toEqual(expected);
    // These can read files with headers.
    for (const source of [
      "INSERT INTO events SELECT v FROM file('a.csv') FORMAT CSV",
      "INSERT INTO events SELECT v FROM file('a.csv') FORMAT CSV;\n",
      "INSERT INTO events SELECT v FROM file('a.csv') FORMAT CSV; -- rows",
      "INSERT INTO events SELECT v FROM file('a.csv') FORMAT CSV /* rows */",
      "INSERT INTO events WITH 1 AS a SELECT v FROM url('http://a', CSV)",
      "INSERT INTO events WITH input (v) AS (SELECT 1) SELECT v FROM input",
      "WITH a AS (SELECT * FROM file('a.csv')) SELECT * FROM a input (v)",
      "INSERT INTO events VALUES (1)",
      "INSERT INTO events SELECT v FROM input('v String') UNION ALL SELECT v FROM file('a.csv') FORMAT JSONEachRow\n{\"v\":\"a\"}",
      "INSERT INTO events FORMAT CSVWithNames\nv\nhello",
      "INSERT INTO events FORMAT TSVRawWithNames\nv\nhello",
      "INSERT INTO events SELECT v FROM input('v String') UNION ALL SELECT v FROM file('a.tsv') FORMAT RawBLOB\nabc",
      "SELECT v FROM file('a.csv')",
    ])
      expect(yield* settings(source), source).toBe(undefined);
  }),
);
