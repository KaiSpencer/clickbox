import { parseSql } from "@clickbox/core/parser";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { resolve } from "node:path";
import { test } from "vitest";
import type { Report, Sample } from "../bench/engine.ts";
import { suggestion } from "./report.ts";
import {
  asSent,
  candidates,
  layout,
  difference,
  granules,
  judge,
  onlyTable,
  type Suggestion,
} from "./suggest.ts";

const types = new Map(
  Object.entries({
    email: "LowCardinality(Nullable(String))",
    id: "UInt64",
    at: "DateTime64(3, 'UTC')",
    tags: "Array(LowCardinality(String))",
    maybe: "Array(Nullable(String))",
    data: "JSON",
    amount: "Nullable(Decimal(18, 2))",
    day: "Date32",
    active: "Bool",
    "odd name": "String",
  }).map(([name, type]) => [name, { type }]),
);

it.effect.each<[string, string[]]>([
  ["email = {e:String}", ["email bloom_filter"]],
  ["{e:String} = t.email", ["email bloom_filter"]],
  ["id IN {ids:Array(UInt64)}", ["id bloom_filter"]],
  ["has(tags, {t:String})", ["tags bloom_filter"]],
  ["at >= now() - 60 AND at < now()", ["at minmax"]],
  ["id = 1 AND id = 2 AND at > now()", ["id bloom_filter", "at minmax"]],
  ["amount > 100 AND day < {d:Date32}", ["amount minmax", "day minmax"]],
  ["active = {a:Bool}", ["active bloom_filter"]],
  // A bloom_filter does not take these types.
  ["has(maybe, 'a')", []],
  ["amount = 100 AND day = {d:Date32}", []],
  // Not every row has to pass these.
  ["email = 'a' OR id = 1", []],
  ["NOT email = 'a'", []],
  ["email != 'a'", []],
  // Nothing to compare with, or no column that an index takes.
  ["email = lower(email)", []],
  ["lower(email) = 'a'", []],
  ["data = 'a'", []],
  ["`odd name` = 'a'", []],
  ["missing = 1", []],
  ["tags = ['a']", []],
  ["has([['a']], tags)", []],
])("finds indexes to try for %s", ([where, expected]) =>
  Effect.gen(function* () {
    const tree = yield* parseSql(`SELECT id FROM t WHERE ${where}`);
    expect(candidates(tree, types).map((c) => c.column + " " + c.type)).toEqual(
      expected,
    );
  }),
);

it.effect("tries what the keys cannot serve first", () =>
  Effect.gen(function* () {
    const { served } = yield* layout(
      "CREATE TABLE t (id UInt64, at DateTime, day Date32) ENGINE = MergeTree PARTITION BY toYYYYMM(at) PRIMARY KEY id ORDER BY (id, day)",
    );
    expect([...served].toSorted()).toEqual(["at", "day", "id"]);
    const tree = yield* parseSql(
      "SELECT 1 FROM t WHERE id = 1 AND at > now() AND day > today() AND active = true AND email = 'a'",
    );
    expect(candidates(tree, types, served).map((c) => c.column)).toEqual([
      "active",
      "email",
      "id",
    ]);
  }),
);

it.effect.each<[string, string | undefined]>([
  ["SELECT 1 FROM t WHERE id = 1", "t"],
  ["SELECT 1 FROM t FINAL WHERE id = 1", undefined],
  ["SELECT 1 FROM app.t WHERE id = 1", undefined],
  ["SELECT 1 FROM t JOIN u USING id", undefined],
  ["SELECT 1 FROM t, numbers(3)", undefined],
  ["SELECT 1 FROM (SELECT 1 FROM t)", undefined],
  ["WITH x AS (SELECT 1 FROM t) SELECT 1 FROM x", undefined],
  ["SELECT 1 FROM t UNION ALL SELECT 1 FROM t", undefined],
  ["SELECT 1 FROM t WHERE id IN (SELECT id FROM u)", undefined],
  ["SELECT 1 FROM t WHERE id = (SELECT 1)", undefined],
])("knows the only table of %s", ([sql, expected]) =>
  Effect.gen(function* () {
    expect(onlyTable(yield* parseSql(sql))).toBe(expected);
  }),
);

it.effect("compares what decides how much of a table is read", () =>
  Effect.gen(function* () {
    const table = (columns: string, rest = "ORDER BY id") =>
      `CREATE TABLE t (id UInt64${columns}) ENGINE = MergeTree ${rest}`;
    const index = ", INDEX i id TYPE minmax GRANULARITY 1";
    // Another database, engine and format, as on a server.
    expect(
      yield* difference(
        table(index),
        "CREATE TABLE app.t (`id` UInt64, INDEX i id TYPE minmax GRANULARITY 1) ENGINE = ReplicatedMergeTree('/a', '{replica}') ORDER BY id SETTINGS index_granularity = 8192",
      ),
    ).toBeUndefined();
    const long = "ORDER BY (id, id)";
    expect(
      yield* difference(table("", long), table("", "PRIMARY KEY id " + long)),
    ).toBe("primary key");
    for (const [other, expected] of [
      [table(index, "ORDER BY (id, id)"), "sorting key"],
      [table(index, "PRIMARY KEY id ORDER BY (id, id)"), "sorting key"],
      [table(index, "PARTITION BY id ORDER BY id"), "partition key"],
      [table(""), "indexes"],
      [table(index.replace("1", "2")), "indexes"],
      [table(index + ", PROJECTION p (SELECT id)"), "projections"],
      [
        table(index, "ORDER BY id SETTINGS index_granularity = 1024"),
        "index_granularity",
      ],
    ] as const)
      expect(yield* difference(table(index), other), other).toBe(expected);
    // Bytes that are not UTF-8 are compared too.
    const filter = (byte: string) =>
      table(`, c String, INDEX i (c = '\\x${byte}') TYPE minmax`);
    expect(yield* difference(filter("FF"), filter("FE"))).toBe("indexes");
    expect(yield* difference(filter("FF"), filter("FF"))).toBeUndefined();
    const day = (type: string) => table(`, d ${type}, e String`);
    for (const other of ["Date32", "Date ALIAS toDate(id)"]) {
      expect(yield* difference(day("Date"), day(other))).toBe("d column");
    }
    expect(
      yield* difference(day("Date"), day("Date DEFAULT today()")),
    ).toBeUndefined();
    expect(yield* difference(day("Date"), table(", e String"))).toBe(
      "d column",
    );
    expect(yield* difference(table(", e String"), day("Date"))).toBe(
      "d column",
    );
  }),
);

it.effect("sends Enum parameters as the application does", () =>
  Effect.gen(function* () {
    const other = "SELECT 1 FROM t WHERE at > {at:DateTime('Europe/Paris')}";
    expect(yield* asSent(other)).toBe(other);
    expect(yield* asSent(other + " AND s = {s:Enum('b', 'a')}")).toBe(
      other + " AND s = CAST({s:Enum('b', 'a')} AS String)",
    );
    expect(yield* asSent("SELECT 1 SETTINGS max_threads = 1")).toBe(
      "SELECT 1 SETTINGS max_threads = 1",
    );
  }),
);

const plan = (index: string) => `ReadFromMergeTree (candidate.users)
   Indexes:
     PrimaryKey
       Condition: true
       Granules: 120/120
     Skip
       Name: ${index}
       Description: bloom_filter GRANULARITY 1
       Parts: 3/5
       Granules: 4/120
     Skip
       Name: other
       Granules: 1/4`;
test("reads what an index kept from the plan", () => {
  expect(granules(plan("a_bloom"), "users", "a_bloom")).toEqual({
    selected: 4,
    total: 120,
  });
  expect(granules(plan("a_bloom_2"), "users", "a_bloom")).toBeNull();
  expect(granules(plan("a_bloom"), "customers", "a_bloom")).toBeNull();
});

// As ClickHouse 26.8 prints them. 26.3 only indents.
const step = (
  table: string,
  kept: number,
  line: string,
) => `ReadFromMergeTree (candidate.${table})
${line}     Parts: 1 | Granules: ${kept}
${line}     Indexes:
${line}       PrimaryKey
${line}         Condition: true
${line}         Granules: 24/24
${line}       Skip
${line}         Name: a_bloom
${line}         Description: bloom_filter GRANULARITY 1
${line}         Granules: ${kept}/24
${line}       Ranges: ${kept}`;
test("reads a plan that is drawn as a tree", () => {
  const nested = `Aggregating
│  Keys:
└──Filter
   │  Filter column: a = 1
   └──${step("users", 3, "      ")}`;
  expect(granules(nested, "users", "a_bloom")).toEqual({
    selected: 3,
    total: 24,
  });
  const union = `Union
├──${step("customers", 5, "│")}
├──${step("users", 3, "│")}
└──${step("users", 1, " ")}`;
  expect(granules(union, "users", "a_bloom")).toEqual({
    selected: 4,
    total: 48,
  });
  expect(granules(union, "customers", "a_bloom")).toEqual({
    selected: 5,
    total: 24,
  });
});

const samples = (rows: number, ms: number): Sample[] =>
  Array.from({ length: 4 }, () => ({
    ms,
    rows,
    bytes: rows,
    memory: 1,
    marks: 1,
  }));
const file = resolve("queries/a.sql");
const judged = (values: {
  plan?: string;
  before?: Sample[];
  after?: Sample[];
  changed?: boolean;
  other?: Sample[];
  otherChanged?: boolean;
}) => {
  const fixture = (table: string) => ({
    table,
    source: "",
    rows: 100_000,
    file: table + ".csv",
  });
  const one = (
    name: string,
    after: Sample[],
    candidate: string,
    before = samples(1_000_000, 100),
  ) => ({
    name,
    added: false,
    results: "report" as const,
    changed: false,
    plans: { baseline: "", candidate },
    sql: { baseline: "", candidate: "" },
    baseline: before,
    candidate: after,
  });
  const report: Report = {
    version: "26.8",
    base: "a",
    head: "b",
    runs: 4,
    warmup: 1,
    loads: [
      { table: "users", count: 9, baseline: [2], candidate: [1] },
      { table: "countries", count: 250, baseline: [], candidate: [] },
    ],
    sizes: { baseline: 1, candidate: 2 },
    cases: [
      {
        ...one(
          "Own",
          values.after ?? samples(1000, 10),
          values.plan ?? plan("i"),
          values.before,
        ),
        changed: values.changed ?? false,
      },
      {
        ...one("Other", values.other ?? samples(1_000_000, 100), ""),
        changed: values.otherChanged ?? false,
      },
    ],
  };
  const tests = [
    { name: "Own", file, params: { id: 1n, tags: new Map([["a", 2n]]) } },
    { name: "Other", file: resolve("queries/b.sql"), params: {} },
  ];
  return judge(
    report,
    { tests, fixtures: [fixture("users"), fixture("countries")] },
    file,
    "users",
    "i",
    {},
  );
};
test("suggests an index only when the plan and the rows agree", () => {
  expect(judged({}).helps).toBe(true);
  // Fewer rows for another reason.
  expect(judged({ plan: plan("another") }).helps).toBe(false);
  expect(judged({ plan: plan("i").replace("4/120", "120/120") }).helps).toBe(
    false,
  );
  // The index is used, for less than a quarter of the rows.
  expect(judged({ after: samples(900_000, 90) }).helps).toBe(false);
  expect(judged({ after: samples(1000, 200) }).helps).toBe(false);
  // Slower, but below the threshold of `clickbox bench`.
  expect(judged({ after: samples(1000, 120) }).helps).toBe(false);
  expect(judged({ after: samples(1000, 100) }).helps).toBe(true);
  expect(judged({ changed: true })).toMatchObject({
    helps: false,
    changed: true,
  });
});

test("tells a slower query from times that vary", () => {
  const base = [3, 4, 9, 3, 12, 5, 7, 3, 6, 4];
  const helps = (after: number[], before = base) =>
    judged({
      before: before.map((ms) => samples(1_000_000, ms)[0]!),
      after: after.map((ms) => samples(1000, ms)[0]!),
    }).helps;
  // The median goes from 4.5 to 8 ms, but only six runs are slower.
  expect(helps([8, 9, 2, 11, 3, 8, 2, 14, 9, 8].with(8, 5))).toBe(true);
  // One more, and it counts.
  expect(helps([8, 9, 2, 11, 3, 8, 2, 14, 9, 8])).toBe(false);
  // As fast in every run, and slower in most runs with a lower median.
  expect(helps(base)).toBe(true);
  expect(helps([4, 5, 4, 4, 4, 6, 4, 4, 7, 4.4])).toBe(true);
  // Slower in six runs, and as fast in the others.
  const often = (ms: number, more: number) =>
    helps(
      base.map((_, i) => (i < 6 ? more : ms)),
      base.map(() => ms),
    );
  expect(often(100, 200)).toBe(false);
  expect(often(1000, 1005)).toBe(false);
  expect(often(1000, 1004)).toBe(true);
  expect(often(4, 8)).toBe(true);
  expect(often(4, 9)).toBe(false);
  // By 10%, far below the threshold of `clickbox bench`.
  expect(helps(base.map((ms) => ms * 1.1))).toBe(false);
});

test("shows what got worse next to the gain", () => {
  const {
    benchmarks,
    inserts,
    storage,
    helps,
    samples: loaded,
  } = judged({
    other: samples(1_000_000, 200),
    otherChanged: true,
  });
  expect(helps).toBe(true);
  const shown: Suggestion = {
    result: "index",
    message: "Yes.",
    table: "users",
    index: "INDEX",
    migration: "ALTER",
    trial: {
      version: "26.8",
      samples: loaded,
      benchmarks,
      inserts,
      storage,
    },
  };
  const text = suggestion(shown);
  expect(text).toMatch(
    /^Own +id = "1", tags = \[\["a","2"\]\] +120 → 4 +1,000,000 → 1,000 /m,
  );
  expect(text).toMatch(
    /^Other \(another query\) +index not used .* ms +ms, returns different rows$/m,
  );
  expect(text).toContain("Inserts: 2 → 1 rows a second. Storage: 1 B → 2 B.");
  expect(text).toContain("users.csv (9 rows), countries.csv (250 rows)");
});
