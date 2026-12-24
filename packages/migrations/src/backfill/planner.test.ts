import { parseSql } from "@clickbox/core/parser";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { stoppedBy } from "../attempt.ts";
import { unclear } from "./visible.ts";
import { readJob } from "../backfill.ts";
import { decodeSpec, loadDefinition, planDefinition } from "./planner.ts";
import { predicate, type Spec } from "./ranges.ts";

const spec: Spec = {
  version: 2,
  source: "events",
  destination: "copies",
  range: { column: "id", type: "UInt64", from: 0, to: 10 },
  strategy: "range",
  batchSize: 5,
};
const where = "WHERE id >= {from:UInt64} AND id < {to:UInt64}";
const insert = `INSERT INTO copies (id, settings, outfile) SELECT id, settings, outfile FROM events ${where}`;
const verify = `SELECT count(settings) = 0 AS ok FROM copies ${where}`;
const loaded = (sql: string, check: string) =>
  Effect.result(loadDefinition("job", spec, sql, check));

it.effect("accepts columns that are called settings or outfile", () =>
  Effect.gen(function* () {
    expect((yield* loaded(insert, verify))._tag).toBe("Success");
  }),
);
it.effect.each([
  [insert + " SETTINGS max_threads = 1", verify],
  [insert.replace(" SELECT", " SETTINGS async_insert = 1 SELECT"), verify],
  [insert, verify + " SETTINGS max_threads = 1"],
  [
    insert,
    `SELECT (SELECT count() FROM copies ${where} SETTINGS max_threads = 1) = 0 AS ok`,
  ],
  [insert, verify + " INTO OUTFILE 'x'"],
] as const)("refuses the clause in %s; %s", ([sql, check]) =>
  Effect.gen(function* () {
    const result = yield* loaded(sql, check);
    expect(result._tag === "Failure" && String(result.failure.reason)).toMatch(
      /without SETTINGS or OUTFILE/,
    );
  }),
);

it.effect("reads the older format with the same columns", () =>
  Effect.gen(function* () {
    const read = (sql: string, check: string) =>
      Effect.result(readJob("schema", "job")).pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.succeed(
                path.endsWith("backfill.json")
                  ? '{"source":"events","destination":"copies","from":0,"to":10,"batchSize":5}'
                  : path.endsWith("verify.sql")
                    ? check
                    : sql,
              ),
          }),
        ),
        Effect.map((result) => result._tag),
      );
    const plain = insert.replaceAll("settings", "n");
    const clause =
      " SETTINGS additional_table_filters = {'events': 'id < 2', 'copies': 'id < 2'}";
    expect(yield* read(insert, verify)).toBe("Success");
    expect(yield* read(insert, verify + clause)).toBe("Failure");
    expect(yield* read(insert + clause, verify)).toBe("Failure");
    // Released versions accept this one, so a job that has started can finish.
    expect(yield* read(plain, verify + clause)).toBe("Success");
  }),
);

// Its checks read the range column by name, so they must never read another one.
it.effect.each(["v\\xFF", "v\uFFFD"])("refuses the range column %s", (name) =>
  Effect.gen(function* () {
    const ranged = (sql: string) =>
      sql.replaceAll(/\bid (>=|<)/g, `\`${name}\` $1`);
    const read = (json: object) =>
      readJob("schema", "job").pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.succeed(
                path.endsWith("backfill.json")
                  ? JSON.stringify(json)
                  : ranged(path.endsWith("verify.sql") ? verify : insert),
              ),
          }),
        ),
        Effect.flip,
        Effect.map(String),
      );
    const { version: _, range, strategy: __, ...old } = spec;
    expect(yield* read({ ...old, from: 0, to: 10 })).toContain(
      "Expected INSERT INTO destination",
    );
    for (const column of [name, "v\uFFFD"])
      expect(yield* read({ ...spec, range: { ...range, column } })).toContain(
        "Invalid version 2 backfill.json",
      );
    const result = yield* loaded(ranged(insert), ranged(verify));
    expect(result._tag === "Failure" && String(result.failure)).toContain(
      "WHERE `id` >=",
    );
  }),
);

it.effect("keeps the stored definitions out of a job's revision", () =>
  Effect.gen(function* () {
    const read = (json: object) =>
      readJob("schema", "job").pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.succeed(
                path.endsWith("backfill.json")
                  ? JSON.stringify(json)
                  : path.endsWith("verify.sql")
                    ? verify
                    : insert,
              ),
          }),
        ),
        Effect.result,
        Effect.map((r) => (r._tag === "Success" ? r.success : undefined)),
      );
    const checked = { source: "a", destination: "b", view: "c" };
    const old = {
      source: "events",
      destination: "copies",
      from: 0,
      to: 10,
      batchSize: 5,
    };
    for (const json of [old, spec]) {
      const before = yield* read(json);
      const after = yield* read({ checked, ...json });
      expect(before?.checked).toBeUndefined();
      expect(after).toEqual({ ...before, checked });
      expect(yield* read({ ...json, checked: { source: "a" } })).toBe(
        undefined,
      );
    }
  }),
);

const planned = Effect.fn(function* (
  range: object,
  type: string,
  partition = "",
  more: object = {},
) {
  const spec = yield* decodeSpec(
    JSON.stringify({
      version: 2,
      source: "s",
      destination: "d",
      strategy: partition ? "partition" : "range",
      range: { column: "k", ...range },
      batchSize: partition
        ? undefined
        : "type" in range && range.type === "UInt64"
          ? 7
          : { unit: "day", count: 1 },
      ...more,
    }),
    "j",
  );
  const where = predicate(spec.range);
  const table = (name: string, rest = "") => ({
    name,
    engine: "MergeTree",
    columns: [["k", type]] as [string, string][],
    sql: `CREATE TABLE ${name} (k ${type}) ENGINE = MergeTree ${rest}`,
  });
  const job = yield* loadDefinition(
    "j",
    spec,
    `INSERT INTO d (k) SELECT k FROM s WHERE ${where}`,
    `SELECT count() > 0 AS ok FROM d WHERE ${where}`,
  );
  return yield* planDefinition(job, [
    table("s", partition && "PARTITION BY " + partition),
    table("d"),
  ]);
});
const january = { type: "Date", from: "2025-01-15", to: "2025-04-02" };

// Values from before a range could be days of a DateTime. Another revision
// blocks a job that has started.
it.effect.each([
  [
    "UInt32",
    { type: "UInt64", from: 0, to: 40 },
    "",
    "27376fdf90494111e8a1c6e797d97564c1c7695c5095cd1a0defa9fddad1e353",
  ],
  [
    "Date",
    january,
    "toYYYYMM(k)",
    "3665702f0957acdcf60f6b0569b8ef29685eb5bb7edf5f70fcffaed0ff05702e",
  ],
  [
    "DateTime('UTC')",
    {
      type: "DateTime",
      from: "2025-01-01T00:30:00Z",
      to: "2025-01-03T00:00:00Z",
    },
    "toDate(k)",
    "a12cccc59b204130d8b2b56d1e96cbe7dd8c88f740c24bc11574d7609ca974f3",
  ],
] as const)(
  "keeps the revision of a job by %s",
  ([type, range, partition, revision]) =>
    Effect.gen(function* () {
      const job = yield* planned(range, type, partition);
      expect(job).toMatchObject({ revision, followsServer: false });
    }),
);

it.effect("plans days of a DateTime, by partition or by range", () =>
  Effect.gen(function* () {
    const server = { ...january, toDate: true };
    const zone = { ...january, toDate: "Asia/Tokyo" };
    const revisions = new Set<string>();
    for (const [range, type, partition, batches, followsServer] of [
      [server, "DateTime", "", 77, true],
      [server, "DateTime", "toYYYYMM(k)", 4, true],
      [server, "DateTime('Asia/Tokyo')", "toYYYYMMDD(k)", 77, false],
      [server, "DateTime('UTC')", "toDate(k)", 77, false],
      [zone, "DateTime", "", 77, false],
      [{ ...zone, toDate: "UTC" }, "DateTime", "", 77, false],
    ] as const) {
      const job = yield* planned(range, type, partition);
      expect(job.followsServer).toBe(followsServer);
      expect(job.batches).toHaveLength(batches);
      revisions.add(job.revision);
    }
    expect(revisions.size).toBe(6);
  }),
);

it.effect.each([
  [{ ...january, toDate: "UTC" }, "DateTime", "toDate(k)", /another time zone/],
  // Batches of the column itself are times, not days.
  [{ ...january, toDate: true }, "DateTime", "k", /supported calendar key/],
  [{ ...january, toDate: true }, "Date", "", /has type Date\./],
  [{ ...january, toDate: true }, "DateTime64(3)", "", /DateTime64\(3\)/],
  [january, "DateTime", "", /matching range column/],
  [{ ...january, toDate: false }, "DateTime", "", /Invalid version 2/],
  [{ ...january, toDate: "UTC')--" }, "DateTime", "", /Invalid version 2/],
  [
    { ...january, type: "DateTime", toDate: true },
    "DateTime",
    "",
    /Invalid version 2/,
  ],
] as const)("refuses the range %o on %s", ([range, type, partition, reason]) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(planned(range, type, partition));
    expect(error.reason).toMatch(reason);
  }),
);

it.effect("runs days of a DateTime one batch at a time", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      planned({ ...january, toDate: true }, "DateTime", "", { concurrency: 2 }),
    );
    expect(error.reason).toMatch(/Use concurrency 1/);
  }),
);

it("names the limit that stopped a batch", () => {
  const stopped = (reason: string | undefined, message: string) =>
    stoppedBy({ reason, cause: new Error(message) });
  expect(
    stopped(
      "TOO_MANY_ROWS",
      "Limit for rows to GROUP BY exceeded: has 100 rows, maximum: 10",
    ),
  ).toBe(
    " ClickHouse stopped it with TOO_MANY_ROWS, because of the setting max_rows_to_group_by.",
  );
  expect(
    stopped(
      "TOO_MANY_ROWS",
      "Limit for rows (controlled by 'max_rows_to_read' setting) exceeded",
    ),
  ).toContain("the setting max_rows_to_read.");
  expect(stopped("MEMORY_LIMIT_EXCEEDED", "secret")).toBe(
    " ClickHouse stopped it with MEMORY_LIMIT_EXCEEDED.",
  );
  // Messages of ClickHouse that do not name the setting.
  for (const [reason, message, setting] of [
    [
      "TOO_MANY_ROWS",
      "Limit for rows or bytes to read exceeded, max rows: 15.00, current rows: 16.00: While executing Numbers.",
      "max_rows_to_read",
    ],
    [
      "TOO_MANY_BYTES",
      "Limit for rows or bytes to read exceeded, max bytes: 1.00 B, current bytes: 511.01 KiB",
      "max_bytes_to_read",
    ],
    [
      "TIMEOUT_EXCEEDED",
      "Timeout exceeded: elapsed 1000.187 ms, maximum: 1000.000 ms.",
      "max_execution_time",
    ],
    [
      "MEMORY_LIMIT_EXCEEDED",
      "Query memory limit exceeded: would use 13.72 MiB",
      "max_memory_usage",
    ],
  ] as const)
    expect(stopped(reason, message)).toBe(
      ` ClickHouse stopped it with ${reason}, because of the setting ${setting}.`,
    );
  expect(stopped("ACCESS_DENIED", "secret")).toBe("");
  expect(stopped(undefined, "socket hang up")).toBe("");
});

it.effect("knows when the rows of a job surely depend only on its range", () =>
  Effect.gen(function* () {
    const filter = "WHERE k >= {from:UInt64} AND k < {to:UInt64}";
    for (const [query, certain] of [
      ["SELECT k FROM s", true],
      ["SELECT * FROM s", true],
      ["SELECT k, other AS o, count() AS n FROM s", true],
      ["SELECT k AS k, s.k AS o FROM s", true],
      // A column can be named `s.k`, or `s` can be a tuple.
      ["SELECT s.k AS k FROM s", false],
      // These can replace the source or rename its columns.
      ["WITH s(k) AS (SELECT other FROM s) SELECT k FROM s", false],
      ["WITH s AS (SELECT * FROM o) SELECT k FROM s", false],
      ["SELECT COLUMNS('^x$') APPLY(toUInt64, 'k') FROM s", false],
      ["SELECT real AS {name:Identifier} FROM s", false],
      ["SELECT k, count(DISTINCT x) AS n FROM s", true],
      ["SELECT k, tag FROM s ARRAY JOIN tags AS tag", true],
      // A second filter can skip other rows than the range.
      ["SELECT k FROM s PREWHERE paid", false],
      ["SELECT k FROM s SAMPLE 1/2", false],
      ["SELECT k, x IN (SELECT x FROM s WHERE x > 1) AS o FROM s", false],
      ["SELECT k, x IN (SELECT x FROM s JOIN o ON x > y) AS z FROM s", false],
      ["SELECT k FROM s AS s(k)", false],
      ["SELECT k FROM s AS s(other, k)", false],
      ["SELECT k AS day, max(k) AS last FROM s", true],
      ["SELECT toDate(k) AS d, arrayMap(k -> k + 1, [1]) AS a FROM s", true],
      ["WITH 5 AS n SELECT k + n FROM s", true],
      ["SELECT k, k IN (SELECT k FROM s) AS o FROM s", true],
      ["SELECT other AS k FROM s", false],
      ["SELECT s.other AS k FROM s", false],
      ["SELECT x.k AS k FROM s", false],
      ["SELECT max(other AS k) FROM s", false],
      ["SELECT other + 1 AS k FROM s", false],
      ["WITH other AS k SELECT 1 FROM s", false],
      ["WITH k AS (SELECT 1) SELECT 1 FROM s", false],
      ["SELECT * REPLACE (other AS k) FROM s", false],
      ["SELECT k, k IN (SELECT other AS k FROM s) FROM s", false],
      ["SELECT (SELECT max(other) FROM s) AS k FROM s", false],
      ["SELECT k FROM s AS k", false],
    ] as const) {
      const ast = yield* parseSql(`INSERT INTO d ${query} ${filter}`);
      expect([query, unclear(ast, "k") === undefined]).toEqual([
        query,
        certain,
      ]);
    }
    for (const [clause, certain] of [
      ["GROUP BY k", true],
      ["GROUP BY ALL", true],
      ["ORDER BY k", true],
      ["GROUP BY k HAVING k > 1", false],
      ["QUALIFY k > 1", false],
      ["LIMIT 1", false],
      ["LIMIT 1 BY k", false],
    ] as const)
      expect([
        clause,
        unclear(
          yield* parseSql(`INSERT INTO d SELECT k FROM s ${filter} ${clause}`),
          "k",
        ) === undefined,
      ]).toEqual([clause, certain]);
    const nested = (query: string) => `SELECT k, x IN (${query}) AS o FROM s`;
    for (const [query, message] of [
      ["SELECT DISTINCT k FROM s", /uses DISTINCT\..* Use GROUP BY instead\.$/],
      ["SELECT k FROM s FINAL", /uses FINAL\. A backfill can't use it/],
      ["SELECT count() OVER (PARTITION BY k) FROM s", /uses a window function/],
      ["SELECT 1 + row_number() OVER () FROM s", /uses a window function/],
      [nested("SELECT DISTINCT x FROM s"), /uses DISTINCT/],
      [nested("SELECT x FROM s FINAL"), /uses FINAL/],
      [nested("SELECT count() OVER () FROM s"), /uses a window function/],
      [
        nested("SELECT x FROM s UNION DISTINCT SELECT x FROM s"),
        /uses UNION, INTERSECT or EXCEPT in /,
      ],
      [
        nested("SELECT x FROM s UNION ALL SELECT x FROM s"),
        /uses UNION, INTERSECT or EXCEPT in /,
      ],
      [
        nested("SELECT x FROM s EXCEPT DISTINCT SELECT x FROM s"),
        /uses UNION, INTERSECT or EXCEPT in /,
      ],
    ] as const)
      expect(
        unclear(yield* parseSql(`INSERT INTO d ${query} ${filter}`), "k"),
      ).toMatch(message);
    // Names that functions, parameters and tables have too.
    for (const key of ["count", "from", "s"])
      expect(
        unclear(
          yield* parseSql(
            `INSERT INTO d SELECT \`${key}\`, count() AS n FROM s WHERE \`${key}\` >= {from:UInt64} GROUP BY \`${key}\``,
          ),
          key,
        ),
      ).toBeUndefined();
  }),
);
