import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import * as FileSystem from "effect/FileSystem";
import { describe, expect, it } from "@effect/vitest";
import type { Snapshot } from "../catalog.ts";
import { load } from "../source.ts";
import {
  checkDestination,
  checkStored,
  originalColumns,
  quoter,
  readView,
  render,
  sumType,
} from "./scaffold.ts";

type Table = Snapshot[number];
const source: Table = {
  name: "events",
  engine: "MergeTree",
  columns: [
    ["day", "Date"],
    ["country", "LowCardinality(String)"],
    ["code", "LowCardinality(Nullable(FixedString(4)))"],
    ["status", "Enum8('LowCardinality(x)' = 1, 'it\\'s (' = 2)"],
    ["user", "Nullable(UInt32)"],
    ["amount", "Int32"],
    ["bonus", "Nullable(Int32)"],
    ["price", "Decimal(9, 2)"],
    ["ratio", "Float64"],
    ["label", "String"],
    ["place", "Point"],
    ["sum(amount)", "String"],
    ["pair", "Tuple(account UInt32, `Float64 x` LowCardinality(String))"],
    ["rates", "Tuple(low UInt32, high Float64)"],
    ["tags", "Array(LowCardinality(String))"],
    ["marks", "Tuple(`it's` Float64, `b's` UInt32)"],
    ["kind", "Enum8('Float' = 1, 'it\\'s JSON' = 2)"],
    ["roll", "UInt32"],
    ["ts", "DateTime"],
    ["local", "Nullable(DateTime('Asia/Tokyo'))"],
    ["precise", "DateTime64(3)"],
    ["far", "Nullable(Date32)"],
  ],
  sql: "CREATE TABLE events (day Date, label String, roll UInt32 ALIAS rand()) ENGINE = MergeTree ORDER BY day",
};
const destination = (
  columns: Record<string, string>,
  storage = "MergeTree ORDER BY day",
): Table => ({
  name: "daily",
  engine: /^\w+/.exec(storage)![0],
  columns: Object.entries(columns),
  sql: `CREATE TABLE daily (${Object.entries(columns)
    .map((c) => c.join(" "))
    .join(", ")}) ENGINE = ${storage}`,
});
const read = (query: string) => readView("daily_mv", query, source);
const check = (query: string, target: Table) =>
  Effect.gen(function* () {
    const shape = yield* read(query);
    yield* checkStored(
      "daily_mv",
      [...shape.keys, ...shape.values].flatMap((o) => o.column ?? []),
      source,
      new Set(),
    );
    yield* checkDestination("daily_mv", shape, source, target);
    return shape;
  });
const reason = (effect: Effect.Effect<unknown, { reason: string }>) =>
  Effect.map(Effect.flip(effect), (e) => e.reason);

describe("readView", () => {
  // Names as definitions are read. SQL writes the first one as `t\\xFF`.
  it.effect("tells days of columns apart whose names look the same", () =>
    Effect.gen(function* () {
      const names = ["t\uDCFF", "t\uFFFD"];
      const twin = {
        ...source,
        columns: names.map((n) => [n, "DateTime('UTC')"] as const),
      };
      const query = (group: string) =>
        "SELECT toDate(`t\\xFF`) AS a, toDate(`t\uFFFD`) AS b, count() AS n FROM events GROUP BY toDate(`t\\xFF`), " +
        group;
      const { keys } = yield* readView("mv", query("toDate(`t\uFFFD`)"), twin);
      expect(keys).toEqual([
        { name: "a", column: names[0], day: true },
        { name: "b", column: names[1], day: true },
      ]);
      const twice = yield* Effect.flip(
        readView("mv", query("toDate(`t\\xFF`)"), twin),
      );
      expect(String(twice)).toContain("every GROUP BY column once");
    }),
  );

  it.effect("reads days of a time, by alias or by expression", () =>
    Effect.gen(function* () {
      const { keys } = yield* read(
        "SELECT toDate(ts) AS d, toDate(ts, 'Asia/Tokyo') AS e, toDate(local) AS f, ts, count() AS n FROM events GROUP BY toDate(ts), e, toDate(local), ts",
      );
      expect(keys).toEqual([
        { name: "d", column: "ts", day: true },
        { name: "e", column: "ts", day: "Asia/Tokyo" },
        { name: "f", column: "local", day: true },
        { name: "ts", column: "ts" },
      ]);
      const query =
        "SELECT toDate(ts) AS d, toDate(local) AS f, count() AS n FROM events GROUP BY d, f";
      yield* check(
        query,
        destination({ d: "Date", f: "Nullable(Date)", n: "UInt64" }),
      );
      for (const [name, type] of [
        ["d", "Date32"],
        ["d", "DateTime"],
        ["f", "Date"],
      ])
        expect(
          yield* reason(
            check(
              query,
              destination({
                d: "Date",
                f: "Nullable(Date)",
                n: "UInt64",
                [name!]: type!,
              }),
            ),
          ),
        ).toMatch(new RegExp(`key ${name} has type .* in the view`));
    }),
  );

  it.effect("reads keys and aggregates, with aliases in GROUP BY", () =>
    Effect.gen(function* () {
      expect(
        yield* read(
          "SELECT day AS d, country, COUNT(*) AS n, sum(amount) AS amount, max(label) AS last FROM events GROUP BY country, d",
        ),
      ).toEqual({
        keys: [
          { name: "d", column: "day" },
          { name: "country", column: "country" },
        ],
        values: [
          { name: "n", fn: "count", state: false, star: true },
          { name: "amount", fn: "sum", state: false, column: "amount" },
          { name: "last", fn: "max", state: false, column: "label" },
        ],
      });
      expect(
        (yield* read(
          "SELECT day, countState() AS n, SUMState(amount) AS total, uniqExactState(user) AS users FROM events GROUP BY day",
        )).values,
      ).toEqual([
        { name: "n", fn: "count", state: true },
        { name: "total", fn: "sum", state: true, column: "amount" },
        { name: "users", fn: "uniqExact", state: true, column: "user" },
      ]);
    }),
  );

  it.effect.each([
    [
      "day, count() AS n FROM events WHERE amount > 0.5 GROUP BY day",
      /filter compares amount, which has type Int32, with 0\.5/,
    ],
    [
      "day, count() AS amount FROM events WHERE amount > 0 GROUP BY day",
      /filter uses amount, which is also an alias/,
    ],
    [
      "toDate(local) AS day, count() AS n FROM events WHERE day > '2025-01-01' GROUP BY day",
      /day is also a column of events, so the alias is ambiguous/,
    ],
    [
      "day, count() AS n FROM events PREWHERE amount > 0 GROUP BY day",
      /only SELECT/,
    ],
    [
      "day, count() AS n FROM events WHERE amount > 0 GROUP BY day HAVING n > 1",
      /only SELECT/,
    ],
    ["day, count() AS n FROM events GROUP BY day HAVING n > 1", /only SELECT/],
    ["day, count() AS n FROM events GROUP BY day LIMIT 1", /only SELECT/],
    ["day, count() AS n FROM events GROUP BY day WITH TOTALS", /only SELECT/],
    ["day, count() AS n FROM events FINAL GROUP BY day", /only SELECT/],
    ["day, count() AS n FROM events SAMPLE 1/2 GROUP BY day", /only SELECT/],
    ["day, count() AS n FROM events AS e GROUP BY day", /only SELECT/],
    ["day, count() AS n FROM other GROUP BY day", /only SELECT/],
    ["DISTINCT day, count() AS n FROM events GROUP BY day", /only SELECT/],
    ["day, count() AS n FROM events GROUP BY 1", /only SELECT/],
    ["day, count() AS n FROM events GROUP BY ALL", /only SELECT/],
    ["day, sum(amount) OVER () AS n FROM events GROUP BY day", /only SELECT/],
    ["day, count() AS n FROM events, events AS b GROUP BY day", /only SELECT/],
    [
      "day, count() AS n FROM events GROUP BY day UNION ALL SELECT day, count() AS n FROM events GROUP BY day",
      /only SELECT/,
    ],
    ["toDate(day) AS d, count() AS n FROM events GROUP BY d", /already a Date/],
    [
      "toDate(precise) AS d, count() AS n FROM events GROUP BY d",
      /precise, which has type DateTime64\(3\).*outside the years 1970 to 2149/,
    ],
    [
      "toDate(far) AS d, count() AS n FROM events GROUP BY d",
      /outside the years/,
    ],
    [
      "toDate(label) AS d, count() AS n FROM events GROUP BY d",
      /label, which has type String\. Supported is toDate of a DateTime\.$/,
    ],
    [
      "toStartOfMonth(ts) AS m, count() AS n FROM events GROUP BY m",
      /The key m uses toStartOfMonth\. Supported keys are columns and toDate/,
    ],
    [
      "day, toYYYYMM(ts), count() AS n FROM events GROUP BY day, toYYYYMM(ts)",
      /The key toYYYYMM\(ts\) uses toYYYYMM/,
    ],
    ["toDate(ts), count() AS n FROM events GROUP BY toDate(ts)", /with AS/],
    ["toDate(ts + 1) AS d, count() AS n FROM events GROUP BY d", /one column/],
    [
      "toDate(ts, label) AS d, count() AS n FROM events GROUP BY d",
      /one column/,
    ],
    [
      "toDate(ts, 'a\\'b') AS d, count() AS n FROM events GROUP BY d",
      /one column/,
    ],
    // The alias can mean the time or its day, depending on a setting.
    [
      "toDate(ts) AS ts, count() AS n FROM events GROUP BY ts",
      /ts is also a column/,
    ],
    [
      "toDate(ts) AS day, count() AS n FROM events GROUP BY day",
      /day is also a column/,
    ],
    [
      "toDate(ts) AS d, max(label) AS ts FROM events GROUP BY d",
      /ts is also a key/,
    ],
    // These group by more than what they select.
    ["toDate(ts) AS d, count() AS n FROM events GROUP BY ts", /every GROUP BY/],
    [
      "toDate(ts) AS d, count() AS n FROM events GROUP BY toDate(ts, 'UTC')",
      /every GROUP BY/,
    ],
    [
      "toDate(ts) AS d, toDate(ts) AS e, count() AS n FROM events GROUP BY d, e",
      /every GROUP BY/,
    ],
    ["day, sum(DISTINCT amount) AS n FROM events GROUP BY day", /sumDistinct/],
    [
      "day, sum(amount) FILTER (WHERE amount > 1) AS n FROM events GROUP BY day",
      /sumIf/,
    ],
    ["day, any(label) AS n FROM events GROUP BY day", /n uses any/],
    ["day, sum(amount + 1) AS n FROM events GROUP BY day", /of one column/],
    ["day, count(bonus) AS n FROM events GROUP BY day", /without a column/],
    ["day, sum(amount) FROM events GROUP BY day", /with AS/],
    ["day, UNIQState(user) AS n FROM events GROUP BY day", /n uses UNIQState/],
    [
      "day, uniqState(user) AS n FROM events GROUP BY day",
      /n uses uniqState.*cannot prove that a copy is right. Write the job yourself.*new table can use uniqExact/,
    ],
    ["day, uniq(user) AS n FROM events GROUP BY day", /n uses uniq\./],
    [
      "day, quantileState(amount) AS n FROM events GROUP BY day",
      /quantileState/,
    ],
    [
      "day, uniqExactState(user, label) AS n FROM events GROUP BY day",
      /of one column/,
    ],
    ["day AS d, count() AS day FROM events GROUP BY d", /day is also a key/],
    ["day, 1 AS n FROM events GROUP BY day", /only columns/],
    ["day, count() AS n FROM events GROUP BY day, country", /every GROUP BY/],
    ["day, country, count() AS n FROM events GROUP BY day", /every GROUP BY/],
    ["day, day AS d, count() AS n FROM events GROUP BY day", /every GROUP BY/],
    ["day FROM events GROUP BY day", /at least one aggregate/],
    ["day AS label, count() AS n FROM events GROUP BY day", /ambiguous/],
    [
      "day, `sum(amount)`, sum(amount) AS n FROM events GROUP BY day, `sum(amount)`",
      /looks like a function call/,
    ],
  ] as const)("refuses SELECT %s", ([query, message]) =>
    Effect.gen(function* () {
      expect(yield* reason(read("SELECT " + query))).toMatch(message);
    }),
  );
});

describe("checkDestination", () => {
  const sums =
    "SELECT day, country, sum(amount) AS total, sum(bonus) AS extra FROM events GROUP BY day, country";
  const columns = {
    day: "Date",
    country: "String",
    total: "Int64",
    extra: "Nullable(Int64)",
  };
  it.effect.each([
    "MergeTree ORDER BY day",
    "Memory",
    "SummingMergeTree ORDER BY (day, country)",
    "SummingMergeTree ORDER BY (day, country) TTL day + INTERVAL 1 YEAR",
    "SummingMergeTree ORDER BY (day DESC, country) SETTINGS allow_experimental_reverse_key = 1",
    "SummingMergeTree PARTITION BY (toYear(day), toQuarter(day)) ORDER BY (day, country) TTL day",
    "SummingMergeTree PARTITION BY toStartOfMonth(day) ORDER BY (day, country, cityHash64(country) % 8)",
    "SummingMergeTree ORDER BY (day, country) TTL day + INTERVAL 1 YEAR SETTINGS ttl_only_drop_parts = 0",
    "SummingMergeTree ORDER BY (day, country) TTL toMonday(day) + toIntervalMonth(3)",
    "SummingMergeTree((n, total, extra)) PARTITION BY toYYYYMM(day) ORDER BY (country, day)",
  ])("accepts %s", (storage) =>
    check(
      sums.replace("sum(amount)", "count() AS n, sum(amount)"),
      destination({ ...columns, n: "UInt64" }, storage),
    ),
  );

  it.effect.each([
    [{ ...columns, total: "Int32" }, "Memory", /total must have type Int64/],
    [{ ...columns, extra: "Int64" }, "Memory", /extra must have type Nullable/],
    [{ ...columns, day: "DateTime" }, "Memory", /key day has type DateTime/],
    [{ ...columns, more: "String" }, "Memory", /exactly the columns/],
    [columns, "Memory SETTINGS max_rows_to_keep = 100", /max_rows_to_keep/],
    [
      columns,
      "Memory SETTINGS min_bytes_to_keep = 1, max_bytes_to_keep = 100",
      /max_bytes_to_keep.*use a MergeTree table/,
    ],
    [columns, "ReplacingMergeTree ORDER BY day", /uses ReplacingMergeTree/],
    [columns, "SummingMergeTree ORDER BY day", /Add the key country/],
    [
      columns,
      "SummingMergeTree ORDER BY (toYYYYMM(day), country)",
      /Add the key day/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country)",
      /extra is Nullable, so add count/,
    ],
    [
      columns,
      "SummingMergeTree(total) ORDER BY (day, country)",
      /does not add up extra. Add it/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country, total)",
      /does not merge total. Remove it/,
    ],
    [
      columns,
      "SummingMergeTree PARTITION BY total % 2 ORDER BY (day, country)",
      /does not merge total. Remove it/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country) TTL day + INTERVAL 1 DAY DELETE WHERE total < 0",
      /the TTL DELETE WHERE total < 0, which can treat rows/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country) TTL day + INTERVAL 1 DAY DELETE WHERE extra.null",
      /the TTL DELETE WHERE extra.null, which/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country) TTL day DELETE WHERE rowNumberInBlock() = 1",
      /the TTL DELETE WHERE rowNumberInBlock\(\) = 1, which/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country) TTL toDateTime(day) + INTERVAL 1 DAY",
      /the TTL toDateTime\(day\) \+ toIntervalDay\(1\), which/,
    ],
    [
      { ...columns, extra: "Nullable(Int64)", total: "Int64" },
      "SummingMergeTree((total, extra)) PARTITION BY toStartOfInterval(day, INTERVAL 1 MONTH) ORDER BY (day, country)",
      /has toStartOfInterval\(day, toIntervalMonth\(1\)\) in ORDER BY or PARTITION BY/,
    ],
    [
      { ...columns, extra: "Nullable(Int64)", total: "Int64" },
      "SummingMergeTree((total, extra)) ORDER BY (day, country, (toYear(day) + 1) / 2)",
      /has \(toYear\(day\) \+ 1\) \/ 2 in ORDER BY/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country) TTL day + INTERVAL 1 YEAR SETTINGS ttl_only_drop_parts = 1",
      /Turn that setting off/,
    ],
    [
      { ...columns, extra: "Nullable(Int64)", total: "Int64" },
      "SummingMergeTree((total, extra)) PARTITION BY toYear(toDateTime(country)) ORDER BY (day, country)",
      /keep rows of one group apart/,
    ],
    [
      { ...columns, extra: "Nullable(Int64)", total: "Int64" },
      "SummingMergeTree((total, extra)) PARTITION BY toUInt32(CAST('12-23', concat('Date', 'Time'))) ORDER BY (day, country)",
      /keep rows of one group apart/,
    ],
    [
      columns,
      "MergeTree ORDER BY day TTL day + INTERVAL 1 DAY GROUP BY day SET total = sum(total)",
      /TTL that changes values/,
    ],
    [
      columns,
      "SummingMergeTree PARTITION BY day = '12-22' ORDER BY (day, country)",
      /has day = '12-22' in ORDER BY or PARTITION BY.*keep rows of one group apart/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country, extra.null)",
      /does not merge extra. Remove it/,
    ],
    [
      columns,
      "SummingMergeTree ORDER BY (day, country) TTL day + INTERVAL 1 DAY GROUP BY day",
      /TTL that changes values/,
    ],
  ] as const)("refuses %o in %s", ([types, storage, message]) =>
    Effect.gen(function* () {
      expect(yield* reason(check(sums, destination(types, storage)))).toMatch(
        message,
      );
    }),
  );

  it.effect.each([
    ["sum(ratio)", "Float64", /has type Float64/],
    ["max(ratio)", "Float64", /has type Float64/],
    ["max(place)", "Point", /has type Point/],
    ["max(rates)", "Tuple(low UInt32, high Float64)", /has type Tuple/],
    ["max(marks)", "Tuple(`it's` Float64, `b's` UInt32)", /has type Tuple/],
    ["sum(label)", "String", /Only integers and decimals/],
    ["sum(roll)", "UInt64", /roll is an ALIAS column/],
  ] as const)("refuses %s", ([value, type, message]) =>
    Effect.gen(function* () {
      expect(
        yield* reason(
          check(
            `SELECT day, ${value} AS v FROM events GROUP BY day`,
            destination({ day: "Date", v: type }),
          ),
        ),
      ).toMatch(message);
    }),
  );
  it.effect("accepts an enum whose labels look like types", () =>
    check(
      "SELECT day, kind, max(kind) AS v FROM events GROUP BY day, kind",
      destination({
        day: "Date",
        kind: source.columns.find(([name]) => name === "kind")![1],
        v: source.columns.find(([name]) => name === "kind")![1],
      }),
    ),
  );
  it.effect.each(["EPHEMERAL", "ALIAS 1", "MATERIALIZED 1"])(
    "refuses a destination column that is %s",
    (kind) =>
      Effect.gen(function* () {
        const target = destination({ day: "Date", v: "Int64" });
        expect(
          yield* reason(
            check("SELECT day, sum(amount) AS v FROM events GROUP BY day", {
              ...target,
              sql: target.sql.replace("v Int64", "v Int64 " + kind),
            }),
          ),
        ).toMatch(/v is \w+ in daily/);
      }),
  );
  it.effect("refuses a TTL on a column that is added up", () =>
    Effect.gen(function* () {
      const target = destination(
        { day: "Date", v: "Int64" },
        "SummingMergeTree ORDER BY day",
      );
      expect(
        yield* reason(
          check("SELECT day, sum(amount) AS v FROM events GROUP BY day", {
            ...target,
            sql: target.sql.replace(
              "v Int64",
              "v Int64 DEFAULT 7 TTL day + INTERVAL 1 DAY",
            ),
          }),
        ),
      ).toMatch(/Use a TTL that deletes whole rows/);
    }),
  );
  it.effect.each([
    "ORDER BY day",
    "ORDER BY day DESC",
    "PARTITION BY assumeNotNull(day) ORDER BY day",
    "ORDER BY (day, assumeNotNull(day))",
  ])("checks that rows of one group can merge with %s", (clause) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        check(
          "SELECT day, sum(amount) AS v FROM events GROUP BY day",
          destination(
            { day: "Date", v: "Int64" },
            "SummingMergeTree " + clause,
          ),
        ),
      );
      expect(result._tag).toBe(
        clause.includes("assumeNotNull") ? "Failure" : "Success",
      );
      if (result._tag === "Failure")
        expect(String(result.cause)).toMatch(/keep rows of one group apart/);
    }),
  );
  it.effect("refuses min in SummingMergeTree and a float key", () =>
    Effect.gen(function* () {
      expect(
        yield* reason(
          check(
            "SELECT day, min(amount) AS v FROM events GROUP BY day",
            destination(
              { day: "Date", v: "Int32" },
              "SummingMergeTree ORDER BY day",
            ),
          ),
        ),
      ).toMatch(/add up the min values in v/);
      expect(
        yield* reason(
          check(
            "SELECT day, ratio, count() AS v FROM events GROUP BY day, ratio",
            destination({ day: "Date", ratio: "Float64", v: "UInt64" }),
          ),
        ),
      ).toMatch(/key ratio has type Float64/);
    }),
  );
});

describe("AggregatingMergeTree", () => {
  const query =
    "SELECT day, count() AS n, max(label) AS last, avgState(amount) AS mean, uniqExactState(country) AS places, countState() AS rows FROM events GROUP BY day";
  const columns = {
    day: "Date",
    n: "SimpleAggregateFunction(sum, UInt64)",
    last: "SimpleAggregateFunction(max, LowCardinality(String))",
    mean: "AggregateFunction(avg, Int32)",
    places: "AggregateFunction(uniqExact, String)",
    rows: "AggregateFunction(count)",
  };
  const engine = "AggregatingMergeTree ORDER BY day";
  it.effect("accepts states", () =>
    Effect.gen(function* () {
      yield* check(query, destination(columns, engine));
      yield* check(
        query,
        destination(
          {
            ...columns,
            places: "AggregateFunction(uniqExact, LowCardinality(String))",
            rows: "AggregateFunction(count, UInt64)",
            n: "SimpleAggregateFunction(sum, UInt128)",
          },
          engine,
        ),
      );
    }),
  );
  it.effect.each([
    [{ ...columns, n: "UInt64" }, engine, /n must have type SimpleAggregate/],
    [
      { ...columns, n: "SimpleAggregateFunction(max, UInt64)" },
      engine,
      /n must have type SimpleAggregateFunction\(sum, UInt64\)/,
    ],
    [
      { ...columns, mean: "AggregateFunction(avg, Int64)" },
      engine,
      /mean must have type AggregateFunction\(avg, Int32\)/,
    ],
    [
      { ...columns, places: "AggregateFunction(uniq, String)" },
      engine,
      /places must have type AggregateFunction\(uniqExact, String\)/,
    ],
    [columns, "AggregatingMergeTree ORDER BY n", /Add the key day/],
    [columns, "AggregatingMergeTree ORDER BY (day, n)", /does not merge n/],
    [
      columns,
      "AggregatingMergeTree ORDER BY day TTL day + INTERVAL 1 DAY DELETE WHERE n > 5",
      /which can treat rows/,
    ],
    [
      columns,
      "AggregatingMergeTree ORDER BY day TTL day + INTERVAL 1 DAY DELETE WHERE last.size > 1",
      /which can treat rows/,
    ],
    [
      columns,
      "AggregatingMergeTree ORDER BY (day, last.size)",
      /does not merge last. Remove it/,
    ],
  ] as const)("refuses %o in %s", ([types, storage, message]) =>
    Effect.gen(function* () {
      expect(yield* reason(check(query, destination(types, storage)))).toMatch(
        message,
      );
    }),
  );
  it.effect("accepts states of nested types", () =>
    check(
      "SELECT day, uniqExactState(tags) AS t, uniqExactState(pair) AS p FROM events GROUP BY day",
      destination(
        {
          day: "Date",
          t: "AggregateFunction(uniqExact, Array(String))",
          p: "AggregateFunction(uniqExact, Tuple(account UInt32, `Float64 x` String))",
        },
        engine,
      ),
    ),
  );
  it.effect("accepts min of a nested LowCardinality", () =>
    Effect.gen(function* () {
      const query = "SELECT day, min(tags) AS t FROM events GROUP BY day";
      const type = "Array(String)";
      yield* check(query, destination({ day: "Date", t: type }));
      yield* check(
        query,
        destination(
          { day: "Date", t: `SimpleAggregateFunction(min, ${type})` },
          engine,
        ),
      );
    }),
  );
  it.effect("ignores LowCardinality in types, but not in labels", () =>
    Effect.gen(function* () {
      const of = (fn: string, column: string, type: string) =>
        check(
          `SELECT day, ${fn}(${column}) AS v FROM events GROUP BY day`,
          destination({ day: "Date", v: type }, engine),
        );
      const inner = "Nullable(FixedString(4))";
      for (const type of [inner, `LowCardinality(${inner})`]) {
        yield* of(
          "uniqExactState",
          "code",
          `AggregateFunction(uniqExact, ${type})`,
        );
        yield* of("max", "code", `SimpleAggregateFunction(max, ${type})`);
      }
      const label = (name: string) =>
        `SimpleAggregateFunction(min, Enum8('${name}' = 1, 'it\\'s (' = 2))`;
      yield* of("min", "status", label("LowCardinality(x)"));
      expect(yield* reason(of("min", "status", label("x")))).toMatch(
        /v must have type/,
      );
    }),
  );
  it.effect("refuses states in other engines and states of floats", () =>
    Effect.gen(function* () {
      const states = (value: string, type: string, storage: string) =>
        reason(
          check(
            `SELECT day, ${value} AS v FROM events GROUP BY day`,
            destination({ day: "Date", v: type }, storage),
          ),
        );
      expect(
        yield* states(
          "sumState(amount)",
          "AggregateFunction(sum, Int32)",
          "SummingMergeTree ORDER BY day",
        ),
      ).toMatch(/Only AggregatingMergeTree/);
      expect(
        yield* states(
          "avgState(ratio)",
          "AggregateFunction(avg, Float64)",
          engine,
        ),
      ).toMatch(/has type Float64/);
      expect(
        yield* states("avgState(day)", "AggregateFunction(avg, Date)", engine),
      ).toMatch(/Only integers and decimals/);
    }),
  );
  it.effect("filters the source, and never the destination", () =>
    Effect.gen(function* () {
      const shape = yield* read(
        "SELECT day, sum(amount) AS total FROM events WHERE (label LIKE 'a%' OR amount > 5) AND day != '2025-01-02' GROUP BY day",
      );
      expect(shape.filter!.columns).toEqual(["label", "amount", "day"]);
      const { sql, verify } = render(
        shape,
        "events",
        destination({}),
        (c) => `${c} >= {from:Date} AND ${c} < {to:Date}`,
        shape.keys[0]!,
        (name) => name,
        "label = 'a' OR amount > 5",
      );
      expect(sql).toMatchInlineSnapshot(`
        "INSERT INTO daily (day, total)
        SELECT day, sum(amount)
        FROM events
        WHERE (day >= {from:Date} AND day < {to:Date}) AND (label = 'a' OR amount > 5)
        GROUP BY day"
      `);
      expect(verify).toMatchInlineSnapshot(`
        "SELECT NOT EXISTS (
          -- Groups of events that are missing or different in daily
          SELECT day, sum(amount)
          FROM events
          WHERE (day >= {from:Date} AND day < {to:Date}) AND (label = 'a' OR amount > 5)
          GROUP BY day
          EXCEPT ALL
          SELECT day, total
          FROM daily
          WHERE day >= {from:Date} AND day < {to:Date}
        ) AND NOT EXISTS (
          -- Rows of daily that events does not explain
          SELECT day, total
          FROM daily
          WHERE day >= {from:Date} AND day < {to:Date}
          EXCEPT ALL
          SELECT day, sum(amount)
          FROM events
          WHERE (day >= {from:Date} AND day < {to:Date}) AND (label = 'a' OR amount > 5)
          GROUP BY day
        ) AS ok"
      `);
    }),
  );
  it.effect("compares states by their bytes, and sets by their values", () =>
    Effect.gen(function* () {
      const shape = yield* read(
        "SELECT day AS d, count() AS n, avgState(amount) AS mean, uniqExactState(user) AS users FROM events GROUP BY day",
      );
      const { sql, verify } = render(
        shape,
        "events",
        destination({}, "AggregatingMergeTree ORDER BY d"),
        (c) => `${c} >= {from:Date} AND ${c} < {to:Date}`,
        shape.keys[0]!,
        (name) => name,
      );
      expect(sql).toMatchInlineSnapshot(`
        "INSERT INTO daily (d, n, mean, users)
        SELECT day, count(), avgState(amount), uniqExactState(user)
        FROM events
        WHERE day >= {from:Date} AND day < {to:Date}
        GROUP BY day"
      `);
      expect(verify).toMatchInlineSnapshot(`
        "SELECT NOT EXISTS (
          -- Groups of events that are missing or different in daily
          SELECT day, count(), hex(avgState(amount)), uniqExact(user)
          FROM events
          WHERE day >= {from:Date} AND day < {to:Date}
          GROUP BY day
          EXCEPT ALL
          SELECT d, sum(n), hex(avgMergeState(mean)), uniqExactMerge(users)
          FROM daily
          WHERE d >= {from:Date} AND d < {to:Date}
          GROUP BY d
        ) AND NOT EXISTS (
          -- Rows of daily that events does not explain
          SELECT d, sum(n), hex(avgMergeState(mean)), uniqExactMerge(users)
          FROM daily
          WHERE d >= {from:Date} AND d < {to:Date}
          GROUP BY d
          EXCEPT ALL
          SELECT day, count(), hex(avgState(amount)), uniqExact(user)
          FROM events
          WHERE day >= {from:Date} AND day < {to:Date}
          GROUP BY day
        ) AND NOT EXISTS (
          -- Groups in which users holds other values than events
          SELECT day
          FROM (
            SELECT day, uniqExactState(user) AS users
            FROM events
            WHERE day >= {from:Date} AND day < {to:Date}
            GROUP BY day
            UNION ALL
            SELECT d, uniqExactMergeState(users)
            FROM daily
            WHERE d >= {from:Date} AND d < {to:Date}
            GROUP BY d
          )
          GROUP BY day
          HAVING uniqExactMerge(users) != max(finalizeAggregation(users))
        ) AS ok"
      `);
    }),
  );
});

describe("checkStored", () => {
  // Each column: its type, its expression, and whether Clickbox accepts it.
  const computed = [
    ["zero", "UInt32 DEFAULT 0", true],
    ["free", "Decimal(9, 2) DEFAULT 0", true],
    ["blank", "LowCardinality(String) DEFAULT ''", true],
    ["none", "Nullable(String) DEFAULT NULL", true],
    ["off", "Bool DEFAULT false", true],
    ["state", "Enum8('new' = 1, 'old' = 2) DEFAULT 'new'", true],
    ["start", "Date DEFAULT '2025-01-01'", true],
    ["same", "String ALIAS label", true],
    ["next", "UInt32 ALIAS fixed + 1", true],
    ["chain", "UInt32 MATERIALIZED next * 2", true],
    ["bucket", "UInt8 ALIAS cityHash64(label) % 16", true],
    ["month", "UInt32 ALIAS toYYYYMM(day)", true],
    ["monday", "Date ALIAS toMonday(zoned)", true],
    ["hour", "DateTime('UTC') ALIAS toStartOfHour(zoned)", true],

    ["noisy", "UInt32 DEFAULT rand()", false],
    ["deep", "UInt32 ALIAS noisy + 1", false],
    ["stamp", "DateTime ALIAS CURRENT_TIMESTAMP", false],
    ["dict", "UInt32 DEFAULT dictGet('d', 'v', 1)", false],
    // These depend on the time zone of the session.
    ["local_day", "Date ALIAS toDate(ts)", false],
    ["local_hour", "DateTime ALIAS toStartOfHour(ts)", false],
    // These depend on settings.
    ["shown", "String ALIAS toString(flag)", false],
    ["converted", "String ALIAS flag", false],
    ["smallest", "UInt32 ALIAS least(fixed, 5)", false],
    // These depend on the current year.
    ["short_day", "Date DEFAULT '12-31'", false],
    ["parsed", "UInt32 ALIAS toYear(toDateTime(label))", false],
    ["implicit", "DateTime ALIAS label", false],
    ["joined", "UInt32 ALIAS toYear(toDateTime(concat(label, '-12')))", false],
    ["listed", "Array(Date) ALIAS CAST(['12-31'], 'Array(Date)')", false],
    ["built", "UInt32 ALIAS toYear(CAST('12-23', concat('Da', 'te')))", false],
    ["compared", "UInt8 ALIAS day = '12-31'", false],
  ] as const;
  const stored = [
    ["day", "Date"],
    ["label", "String"],
    ["fixed", "UInt32"],
    ["flag", "Bool"],
    ["ts", "DateTime"],
    ["zoned", "DateTime('UTC')"],
  ] as const;
  const table = {
    ...source,
    columns: [...stored, ...computed].map(([name, text]): [string, string] => [
      name,
      text.replace(/ (DEFAULT|ALIAS|MATERIALIZED) .*/, ""),
    ]),
    sql: `CREATE TABLE events (${[...stored, ...computed]
      .map(([name, text]) => `${name} ${text}`)
      .join(", ")}) ENGINE = MergeTree ORDER BY day`,
  };
  const use = (column: string, original: string[] = []) =>
    checkStored("daily_mv", [column], table, new Set(original));
  it.effect.each(computed)("%s %s: %s", ([name, text, accepted]) =>
    Effect.gen(function* () {
      if (accepted) return yield* use(name);
      expect(yield* reason(use(name))).toMatch(
        text.includes("ALIAS")
          ? /ALIAS column.*Write the job yourself/
          : /was added to events or redefined.*Write the job yourself/,
      );
    }),
  );
  it.effect("names the expression that it refuses", () =>
    Effect.gen(function* () {
      expect(yield* reason(use("local_day"))).toContain(
        "its expression toDate(ts) always",
      );
      expect(yield* reason(use("noisy"))).toContain(
        "its DEFAULT expression rand() is not",
      );
      expect(yield* reason(use("deep"))).toContain("noisy + 1");
    }),
  );
  it.effect("accepts any default that every row stores", () =>
    Effect.all([use("noisy", ["noisy"]), use("deep", ["noisy"])]),
  );
  // Through the real files, because one ALTER can hold several actions.
  const original = (sql: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(root + "/20260101000000_a");
      yield* fs.writeFileString(root + "/20260101000000_a/migration.sql", sql);
      return [...(yield* originalColumns(yield* load(root), "events"))];
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  it.effect("follows renames and changes of the source", () =>
    Effect.gen(function* () {
      expect(
        yield* original(`
          CREATE TABLE old (a UInt8, b UInt8, c UInt8, d UInt8, e UInt8, f UInt8 ALIAS a) ENGINE = MergeTree ORDER BY a;
          INSERT INTO old (a) VALUES (1);
          ALTER TABLE old ADD COLUMN x UInt8 DEFAULT rand() AFTER a;
          ALTER TABLE old MODIFY COLUMN b UInt16;
          ALTER TABLE old COMMENT COLUMN b 'text';
          ALTER TABLE old DROP COLUMN c;
          ALTER TABLE old ADD COLUMN c UInt8 DEFAULT rand();
          ALTER TABLE old DROP COLUMN d;
          ALTER TABLE old RENAME COLUMN x TO d;
          ALTER TABLE old ADD COLUMN IF NOT EXISTS b UInt8 DEFAULT rand();
          ALTER TABLE old RENAME COLUMN e TO g;
          ALTER TABLE old ADD COLUMN IF NOT EXISTS e UInt8 DEFAULT rand();
          RENAME TABLE old TO events;
          CREATE TABLE other (a UInt8) ENGINE = Memory;
          ALTER TABLE other ADD COLUMN e UInt8;`),
      ).toEqual(["a", "b", "g"]);
    }),
  );
  it.effect("follows swaps of the source", () =>
    Effect.gen(function* () {
      const swapped = `
        CREATE TABLE events (a UInt8, b UInt8) ENGINE = MergeTree ORDER BY a;
        CREATE TABLE rebuilt (a UInt8, c UInt8) ENGINE = MergeTree ORDER BY a;
        ALTER TABLE rebuilt ADD COLUMN b UInt8 DEFAULT rand();
        EXCHANGE TABLES events AND rebuilt;`;
      expect(yield* original(swapped)).toEqual(["a", "c"]);
      expect(
        yield* original(swapped + "EXCHANGE TABLES rebuilt AND events;"),
      ).toEqual(["a", "b"]);
    }),
  );
  it.effect("drops the columns under a dropped name", () =>
    Effect.gen(function* () {
      expect(
        yield* original(`
          CREATE TABLE events (k UInt8, \`a.b\` UInt32) ENGINE = MergeTree ORDER BY k;
          ALTER TABLE events DROP COLUMN a;
          ALTER TABLE events ADD COLUMN IF NOT EXISTS \`a.b\` UInt32 DEFAULT rand();`),
      ).toEqual(["k"]);
    }),
  );
  it.effect("ignores a CREATE that changes nothing", () =>
    Effect.gen(function* () {
      expect(
        yield* original(`
          CREATE TABLE events (a UInt8) ENGINE = MergeTree ORDER BY a;
          ALTER TABLE events ADD COLUMN b UInt8 DEFAULT rand();
          CREATE TABLE IF NOT EXISTS events (a UInt8, b UInt8 DEFAULT rand()) ENGINE = MergeTree ORDER BY a;`),
      ).toEqual(["a"]);
    }),
  );
});

it.effect("writes SQL that a reviewer can read", () =>
  Effect.gen(function* () {
    const shape = yield* read(
      "SELECT day AS d, country, sum(amount) AS total, sum(price) AS paid FROM events GROUP BY day, country",
    );
    const { sql, verify } = render(
      shape,
      "events",
      destination({}, "SummingMergeTree ORDER BY (d, country)"),
      (c) => `${c} >= {from:Date} AND ${c} < {to:Date}`,
      shape.keys[0]!,
      (name) => name,
    );
    expect(sql).toMatchInlineSnapshot(`
      "INSERT INTO daily (d, country, total, paid)
      SELECT day, country, sum(amount), sum(price)
      FROM events
      WHERE day >= {from:Date} AND day < {to:Date}
      GROUP BY day, country"
    `);
    expect(verify).toMatchInlineSnapshot(`
      "SELECT NOT EXISTS (
        -- Groups of events that are missing or different in daily
        -- HAVING skips groups that SummingMergeTree removes as empty
        SELECT day, country, sum(amount), sum(price)
        FROM events
        WHERE day >= {from:Date} AND day < {to:Date}
        GROUP BY day, country
        HAVING sum(amount) != 0 OR sum(price) != 0
        EXCEPT ALL
        SELECT d, country, sum(total), sum(paid)
        FROM daily
        WHERE d >= {from:Date} AND d < {to:Date}
        GROUP BY d, country
        HAVING sum(total) != 0 OR sum(paid) != 0
      ) AND NOT EXISTS (
        -- Rows of daily that events does not explain
        -- HAVING skips groups that SummingMergeTree removes as empty
        SELECT d, country, sum(total), sum(paid)
        FROM daily
        WHERE d >= {from:Date} AND d < {to:Date}
        GROUP BY d, country
        HAVING sum(total) != 0 OR sum(paid) != 0
        EXCEPT ALL
        SELECT day, country, sum(amount), sum(price)
        FROM events
        WHERE day >= {from:Date} AND day < {to:Date}
        GROUP BY day, country
        HAVING sum(amount) != 0 OR sum(price) != 0
      ) AS ok"
    `);
  }),
);

it.effect("quotes only the names that need it", () =>
  Effect.gen(function* () {
    const names = ["day", "date", "by", "timestamp", "order", "from"];
    const quoted = ["Null", "true", "infinity", "NaN", "a.b", "a`b", "a\n  b"];
    const quote = yield* quoter([...names, ...quoted]);
    expect(names.map(quote)).toEqual(names);
    expect(quoted.map(quote)).toEqual([
      "`Null`",
      "`true`",
      "`infinity`",
      "`NaN`",
      "`a.b`",
      "`a\\`b`",
      "`a\\n  b`",
    ]);
  }),
);

it("knows the type of an exact sum", () => {
  expect(
    [
      "UInt8",
      "Bool",
      "Int64",
      "Int256",
      "LowCardinality(UInt16)",
      "Nullable(Decimal(9, 2))",
      "Decimal(50, 4)",
      "Float32",
      "Nullable(Float64)",
      "Date",
    ].map(sumType),
  ).toEqual([
    "UInt64",
    "UInt64",
    "Int64",
    "Int256",
    "UInt64",
    "Nullable(Decimal(38, 2))",
    "Decimal(76, 4)",
    undefined,
    undefined,
    undefined,
  ]);
});
