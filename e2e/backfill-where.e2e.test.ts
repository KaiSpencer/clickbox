import { basename, join } from "node:path";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import {
  kinds,
  parseFilter,
  readFilter,
} from "../packages/migrations/src/backfill/filter.ts";
import { reload } from "./backfill-jobs.ts";
import { clickboxJson } from "./fixtures.ts";
import { hold, start, STARTED } from "./hold.ts";
import { fixture, serverTests } from "./server.ts";

// For each entry of `kinds`, types with the values that rows have and the
// values that filters compare with. Both have the limits of the type.
const samples: Record<
  string,
  readonly (readonly [
    type: string,
    rows: readonly string[],
    values: readonly string[],
  ])[]
> = {
  Int: [
    ["UInt8", ["0", "1", "5", "255"], ["0", "5", "255"]],
    ["Int16", ["-32768", "-1", "0", "32767"], ["-32768", "0", "32767"]],
    [
      "UInt64",
      ["0", "9007199254740991", "9007199254740992", "18446744073709551615"],
      ["0", "9007199254740991"],
    ],
    [
      "Int64",
      ["-9223372036854775808", "-9007199254740991", "7"],
      ["-9007199254740991", "7"],
    ],
  ],
  Decimal: [
    ["Decimal(5, 2)", ["-999.99", "0", "5", "5.01", "999"], ["-999", "5"]],
    ["Decimal(38, 30)", ["-99999999", "1", "99999999.5"], ["1", "99999999"]],
  ],
  Bool: [["Bool", ["true", "false"], ["true", "false", "1", "0"]]],
  String: [
    [
      "String",
      ["''", "'a'", "'A'", "'a_b'", "'a\\\\'", "'it\\'s\\n'", "'\\xFF'"],
      ["''", "'a'", "'a%'", "'a\\\\_%'", "'it''s\\n'", "'\\xFF'"],
    ],
  ],
  Enum: [
    [
      "Enum8('' = 0, 'new' = 1, 'it\\'s, (' = -2)",
      ["''", "'new'", "'it\\'s, ('"],
      ["''", "'it\\'s, ('"],
    ],
    ["Enum16('b' = 1000, 'a' = 2)", ["'a'", "'b'"], ["'b'"]],
  ],
  Date: [
    [
      "Date",
      ["'1970-01-01'", "'2024-02-29'", "'2149-06-06'"],
      ["'1970-01-01'", "'2024-02-29'", "'2149-06-06'"],
    ],
  ],
  DateTime: [
    [
      "DateTime('America/New_York')",
      // One time that happens twice, and the times around one that is skipped.
      ["0", "1762061400", "1762065000", "1741503599", "1741503600"],
      [
        "'1970-01-02 00:00:00'",
        "'2025-11-02 01:30:00'",
        "'2025-03-09 02:30:00'",
        "'2106-02-06 23:59:59'",
      ],
    ],
  ],
};
const storage = "ENGINE = MergeTree ORDER BY id";
type Row = Record<string, unknown>;

serverTests("Backfills of a view with WHERE", (it) => {
  const wrap = {
    plain: (type: string) => type,
    Nullable: (type: string) => `Nullable(${type})`,
    LowCardinality: (type: string) => `LowCardinality(Nullable(${type}))`,
  };
  const tables = kinds.flatMap((kind) => {
    const found = Object.entries(samples).find(([, types]) =>
      types.every(([type]) => kind.type.test(type)),
    );
    // A new kind needs samples of its own.
    if (!found) throw Error("No samples for " + kind.type);
    return found[1].flatMap(([type, rows, values]) =>
      Object.entries(wrap)
        .filter(([how]) => how !== "LowCardinality" || type === "String")
        .map(([how, of]) => ({ kind, how, type: of(type), rows, values })),
    );
  });
  it.effect.each(tables)(
    "finds the same rows as the view for each filter of $type",
    ({ kind, how, type, rows, values }) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.command(`CREATE TABLE s (id UInt32, c ${type}) ${storage}`);
        const nullable = how !== "plain";
        const filters = Object.values(kind.operators).flatMap((o) =>
          !o.endsWith("IN")
            ? values.map((v) => `c ${o} ${v}`)
            : nullable
              ? []
              : [`c ${o} (${values.join(", ")})`, `c ${o} (${values[0]})`],
        );
        filters.push(
          ...filters.slice(0, 2).map((c) => `NOT (${c})`),
          "c IS NULL",
          "c IS NOT NULL",
          ...(kind.type.test("Bool") ? ["c", "NOT c"] : []),
        );
        const types = new Map([["c", type]]);
        const written = yield* Effect.forEach(filters, (filter) =>
          Effect.flatMap(parseFilter(filter), (tree) =>
            readFilter(tree, (c) => c, String, types),
          ),
        );
        for (const [i, filter] of filters.entries()) {
          yield* f.command(`CREATE TABLE d${i} (id UInt32) ${storage}`);
          yield* f.command(
            `CREATE MATERIALIZED VIEW v${i} TO d${i} AS SELECT id FROM s WHERE ${filter} GROUP BY id`,
          );
        }
        const all = [...rows, ...(nullable ? ["NULL"] : [])];
        yield* f.command(
          `INSERT INTO s SELECT * FROM (${all.map((v, i) => `SELECT ${i} AS id, CAST(${type.startsWith("DateTime") || v === "NULL" ? v : `'${v.replace(/^'|'$/g, "")}'`} AS ${type}) AS c`).join(" UNION ALL ")})`,
        );
        const found = (yield* f.rows(
          written
            .map(
              ({ sql }, i) =>
                `SELECT ${i} AS i, (SELECT arraySort(groupArray(id)) FROM d${i}) AS view, (SELECT arraySort(groupArray(id)) FROM s WHERE (id >= 0) AND (${sql})) AS job`,
            )
            .join(" UNION ALL ") + " ORDER BY i",
        )) as { i: number; view: number[]; job: number[] }[];
        for (const { i, view, job } of found)
          expect({ filter: filters[i], rows: job }).toEqual({
            filter: filters[i],
            rows: view,
          });
        // The comparison means little if the filters find the same rows.
        const answers = new Set(found.map(({ view }) => view.join()));
        expect(answers.size).toBeGreaterThan(2);
        expect(found).toHaveLength(filters.length);
      }),
    60_000,
  );

  // Tables, a view with a filter, and a job for the view.
  const project = Effect.fn(function* (options: {
    readonly columns: string;
    readonly storage?: string;
    readonly key?: string;
    readonly where: string;
    readonly create: string;
    readonly totals?: readonly [columns: string, query: string, engine: string];
    // Changes the migration and the job before the migration is applied.
    readonly edit?: (text: string) => string;
  }) {
    const f = yield* fixture;
    const [columns, query, engine] = options.totals ?? [
      "n UInt64",
      "count() AS n",
      "SummingMergeTree",
    ];
    const daily = (name: string) =>
      `CREATE TABLE ${name} (day Date, ${columns}) ENGINE = ${engine} ORDER BY day;
       CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT ${options.key ?? "day"}, ${query} FROM sales WHERE ${options.where} GROUP BY day;`;
    yield* f.file(
      "schema/sales.sql",
      `CREATE TABLE sales (${options.columns}, id UInt32) ENGINE = MergeTree ${options.storage ?? "ORDER BY id"};
       ${daily("daily")} ${daily("viewed")}`,
    );
    yield* f.exec(["migrate", "generate", "sales"]);
    yield* f.exec(
      `backfill create job --view daily_mv ${options.create}`.split(" "),
    );
    if (options.edit) {
      const [sales] = (yield* f.fs.readDirectory(f.migrations)).filter((n) =>
        n.endsWith("_sales"),
      );
      for (const path of [
        join(f.migrations, sales!, "migration.sql"),
        join(f.cwd, "backfills/job/backfill.json"),
      ]) {
        const text = yield* f.fs.readFileString(path);
        expect(options.edit(text)).not.toBe(text);
        yield* f.fs.writeFileString(path, options.edit(text));
      }
    }
    yield* f.exec(["migrate", "apply"]);
    const job = (action: string, failure?: RegExp, ...more: string[]) =>
      clickboxJson(
        ["backfill", action, "job", "--ingestion-paused", ...more].concat(
          f.migrations,
        ),
        f.url,
        failure,
        f.cwd,
      );
    const path = (file: string) => join("backfills/job", file);
    const read = (file: string) => f.fs.readFileString(join(f.cwd, path(file)));
    return { ...f, job, path, read };
  });
  const january =
    "--from 2025-01-01 --to 2025-01-11 --strategy range --batch-size 4";
  const states = [
    "n SimpleAggregateFunction(sum, UInt64), ids AggregateFunction(uniqExact, UInt32)",
    "count() AS n, uniqExactState(id) AS ids",
    "AggregatingMergeTree",
  ] as const;

  it.effect.each([
    {
      columns:
        "day Date, state LowCardinality(String), price Decimal(9, 2), seen Nullable(DateTime('Asia/Tokyo')), ok Bool",
      values:
        "toDate('2024-12-30') + number % 14, ['paid', 'it''s', unhex('FF'), ''][number % 4 + 1], number / 10, if(number % 3 = 0, NULL, toDateTime(1735689600 + number * 3600)), number % 5 != 0",
      where:
        "(state IN ('paid', '\\xFF') OR price BETWEEN 5 AND 20) AND NOT (seen >= '2025-01-06 12:00:00') AND ok",
      create: january,
    },
    {
      columns: "ts DateTime('America/New_York'), kind Enum8('a' = 1, 'b' = 2)",
      values:
        "toDateTime('2024-12-31 00:00:00', 'UTC') + number * 3607, number % 3 = 0 ? 'a' : 'b'",
      key: "toDate(ts) AS day",
      storage: "PARTITION BY toYYYYMM(ts) ORDER BY ts",
      where: "kind != 'a' AND ts > '2025-01-02 07:00:00'",
      create: january,
      totals: states,
    },
    {
      // Batches without any row that the filter finds.
      columns: "day Date, sent Nullable(Int32)",
      values: "toDate('2025-01-01') + number % 10, if(number < 99, NULL, 1)",
      where: "sent IS NOT NULL",
      create: january,
    },
  ])("copies what the view wrote: $where", (options) =>
    Effect.gen(function* () {
      const f = yield* project(options);
      yield* f.command(
        `INSERT INTO sales SELECT ${options.values}, number FROM numbers(400)`,
      );
      // The view filled both tables. Only one is copied again.
      yield* f.command("TRUNCATE TABLE daily");
      expect(yield* f.job("run")).toMatchObject({ state: "verified" });
      const n = options.totals ? "uniqExactMerge(ids)" : "sum(n)";
      const stored = (table: string) =>
        f.rows(
          `SELECT day, toUInt32(sum(n)) AS rows, toUInt32(${n}) AS ids FROM ${table} WHERE day >= '2025-01-01' AND day < '2025-01-11' GROUP BY day ORDER BY day`,
        );
      const copied = yield* stored("daily");
      expect(copied).toEqual(yield* stored("viewed"));
      const rows = (copied as Row[]).reduce((n, r) => n + Number(r.rows), 0);
      expect(rows).toBeGreaterThan(0);
      expect(rows).toBeLessThan(400);
    }),
  );

  it.effect("stops before it copies if a file was changed", () =>
    Effect.gen(function* () {
      const f = yield* project({
        columns: "day Date, amount Int32",
        where: "amount > 5",
        create: january,
      });
      yield* f.command(
        "INSERT INTO sales SELECT '2025-01-02', number, number FROM numbers(10)",
      );
      yield* f.command("TRUNCATE TABLE daily");
      const verify = yield* f.read("verify.sql");
      yield* f.file(f.path("verify.sql"), verify.replaceAll("> 5", "> 4"));
      yield* f.job("run", /do not agree on the WHERE of its view/);
      expect(yield* f.rows("SELECT * FROM daily")).toEqual([]);
      yield* f.file(f.path("verify.sql"), verify);
      expect(yield* f.job("run")).toMatchObject({ state: "verified" });
    }),
  );

  // The range column finds every row. Only the filter does not.
  it.effect.each([
    ["partition", "PARTITION BY toYYYYMM(toDateTime(seen)) ORDER BY id", ""],
    ["sorting key", "ORDER BY toDate(toDateTime(seen))", ""],
    [
      "skip index",
      "ORDER BY id",
      ", INDEX i toDate(toDateTime(seen)) TYPE minmax GRANULARITY 1",
    ],
  ])(
    "stops if the filter skips rows because of an old %s",
    ([, storage, index]) =>
      Effect.gen(function* () {
        const where = "seen >= 1735689600 AND seen < 1735776000";
        const f = yield* project({
          columns: "day Date, seen UInt32" + index,
          storage,
          where,
          create: january,
        });
        yield* reload(f.url, "sales", "America/New_York");
        yield* f.command(
          "INSERT INTO sales SETTINGS session_timezone='America/New_York' SELECT '2025-01-02', 1735693200, number FROM numbers(10)",
        );
        yield* f.command("TRUNCATE TABLE daily");
        yield* reload(f.url, "sales", "UTC");
        // The view would count all 10 rows.
        expect(
          yield* f.rows(
            `SELECT toUInt32(count()) AS n FROM sales WHERE ${where}`,
          ),
        ).toEqual([{ n: 0 }]);
        yield* f.job(
          "run",
          /ClickHouse skips some rows of sales when it filters by day, seen/,
        );
        expect(yield* f.rows("SELECT * FROM daily")).toEqual([]);
      }),
  );

  // The files and the definitions in them agree, so only the rules of `create`
  // can tell that the filter does not fit the source.
  it.effect.each([
    ["Nullable(UInt8)", /NOT IN for amount, which is Nullable/],
    ["UInt8 ALIAS rand() % 9", /amount is an ALIAS column of sales/],
  ] as const)(
    "checks the filter again if the source and the job were edited to %s",
    ([type, reason]) =>
      Effect.gen(function* () {
        const f = yield* project({
          columns: "day Date, amount UInt8",
          where: "amount NOT IN (1, 2)",
          create: january,
          edit: (text) => text.replace(/(`?amount`?) UInt8/, "$1 " + type),
        });
        yield* f.command(
          "INSERT INTO sales (day, id) SELECT '2025-01-02', number FROM numbers(10)",
        );
        yield* f.command("TRUNCATE TABLE daily");
        yield* f.job("run", reason);
        expect(yield* f.rows("SELECT * FROM daily")).toEqual([]);
      }),
  );
  it.effect("checks the filter again before it verifies a finished job", () =>
    Effect.gen(function* () {
      const f = yield* project({
        columns: "day Date, amount UInt8",
        where: "amount NOT IN (1, 2)",
        create: january,
      });
      expect(yield* f.job("run")).toMatchObject({ state: "verified" });
      yield* f.addMigration(
        "amount",
        [
          "DROP VIEW daily_mv",
          "DROP VIEW viewed_mv",
          "ALTER TABLE sales DROP COLUMN amount",
          "ALTER TABLE sales ADD COLUMN amount Nullable(UInt8)",
        ].join(";\n"),
      );
      const plan = yield* f.exec(["migrate", "plan"]);
      yield* f.exec(["migrate", "apply", "--confirm", plan.confirmation]);
      yield* f.job(
        "reverify",
        /no longer fits its source.*NOT IN for amount, which is Nullable/,
      );
    }),
  );

  it.effect.each([
    "was added again",
    "is being added again",
    "is being added again, behind a gate in this checkout",
    "will be added again by the next migration",
  ] as const)("does not verify wrong rows if a column %s", (when) =>
    Effect.gen(function* () {
      const where = "amount NOT IN (1, 2)";
      const f = yield* project({
        columns: "day Date, amount UInt8",
        where,
        create: january,
      });
      yield* f.command(
        "INSERT INTO sales VALUES ('2025-01-02', 7, 1), ('2025-01-02', 1, 2)",
      );
      yield* f.command("TRUNCATE TABLE daily");
      // Every check of the rows has passed when the run reads the journal again.
      let checks = 0;
      const slow = yield* hold(f.url, (sql) => {
        if (/^SELECT[^]* AS ok\s*$/.test(sql)) checks++;
        return checks > 3 && sql.includes(` FROM ${f.journal} WHERE project`);
      });
      const done = start(
        f,
        slow.url,
        "backfill run job --ingestion-paused --json".split(" "),
      );
      yield* slow.waiting;
      const gate =
        when.endsWith("checkout") &&
        join(
          f.migrations,
          yield* f.addMigration("gate", "CREATE VIEW v AS SELECT 1 AS n"),
        );
      const statements = [
        "DROP VIEW daily_mv",
        "DROP VIEW viewed_mv",
        "ALTER TABLE sales DROP COLUMN amount",
        "ALTER TABLE sales ADD COLUMN amount UInt8 AFTER day",
        `CREATE MATERIALIZED VIEW daily_mv TO daily AS SELECT day, count() AS n FROM sales WHERE ${where} GROUP BY day`,
      ];
      const next = when.endsWith("next migration") ? statements.splice(3) : [];
      yield* f.addMigration("amount", statements.join(";\n"));
      if (next.length) yield* f.addMigration("next", next.join(";\n"));
      // Applied from a checkout that doesn't have the gate.
      const deploy = join(f.cwd, "deploy");
      yield* f.fs.copy(f.migrations, deploy);
      if (gate) {
        yield* f.fs.remove(join(deploy, basename(gate)), { recursive: true });
        yield* f.fs.writeFileString(
          join(gate, "requires.json"),
          '{"backfill":"job"}',
        );
      }
      const plan = yield* clickboxJson(
        ["migrate", "plan", deploy],
        f.url,
        undefined,
        f.cwd,
      );
      const adding = yield* hold(f.url, (sql) =>
        next.length
          ? /"path":"\d+_next/.test(sql) && STARTED.test(sql)
          : /ADD COLUMN amount/.test(sql),
      );
      const applied = start({ ...f, migrations: deploy }, adding.url, [
        "migrate",
        "apply",
        "--confirm",
        plan.confirmation,
      ]);
      yield* adding.waiting;
      if (when === "was added again") {
        adding.release();
        yield* Effect.promise(() => applied);
      }
      slow.release();
      expect(yield* Effect.promise(() => done)).toMatch(
        /A migration started .*_amount.*not recorded as verified/,
      );
      adding.release();
      yield* Effect.promise(() => applied);
      if (gate) yield* f.fs.remove(gate, { recursive: true });
      yield* f.job("resume", /Full-range verification failed/);
      expect(yield* f.rows("SELECT toUInt32(sum(n)) AS n FROM daily")).toEqual([
        { n: 1 },
      ]);
    }),
  );

  it.effect("refuses a filter that can find other rows later", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const columns = "day Date, ts DateTime, code Nullable(UInt8)";
      const filters = [
        ["ts < now()", /DateTime without|now, which can give another/],
        ["code NOT IN (1)", /NOT IN for code, which is Nullable/],
        ["NOT (code IN (1))", /IN for code, which is Nullable/],
        ["id IN (SELECT id FROM events)", /something else than a fixed value/],
      ] as const;
      yield* f.file(
        "schema/sales.sql",
        `CREATE TABLE sales (${columns}, id UInt32) ${storage};
         CREATE TABLE daily (day Date, n UInt64) ENGINE = SummingMergeTree ORDER BY day;` +
          filters
            .map(
              ([where], i) =>
                `CREATE MATERIALIZED VIEW v${i} TO daily AS SELECT day, count() AS n FROM sales WHERE ${where} GROUP BY day;`,
            )
            .join("\n"),
      );
      yield* f.exec(["migrate", "generate", "sales"]);
      for (const [i, [, reason]] of filters.entries())
        yield* clickboxJson(
          `backfill create job --view v${i} ${january}`
            .split(" ")
            .concat(f.migrations),
          f.url,
          reason,
          f.cwd,
        );
      expect(yield* f.fs.exists(join(f.cwd, "backfills"))).toBe(false);
    }),
  );
});
