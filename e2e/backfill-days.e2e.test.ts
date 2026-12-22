import { createClient } from "@clickhouse/client";
import { Effect } from "effect";
import { expect } from "@effect/vitest";
import { proxy } from "./proxy.ts";
import { clickboxJson } from "./fixtures.ts";
import { createUsers, database, fixture, serverTests } from "./server.ts";
import { userName } from "./setup.ts";

// Applies tables and a view, and creates a job for the view.
const project = Effect.fn(function* (options: {
  readonly column: string;
  readonly key: string;
  readonly partition?: string;
  readonly engine?: string;
  readonly totals?: readonly [columns: string, query: string];
  readonly create: string;
}) {
  const f = yield* fixture;
  const [columns, query] = options.totals ?? ["n UInt64", "count() AS n"];
  const daily = (name: string) =>
    `CREATE TABLE ${name} (day Date, ${columns}) ENGINE = ${options.engine ?? "MergeTree"} ORDER BY day;
     CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT ${options.key} AS day, ${query} FROM sales GROUP BY day;`;
  yield* f.file(
    "schema/sales.sql",
    `CREATE TABLE sales (ts ${options.column}, id UInt32, amount Int32) ENGINE = MergeTree ${options.partition ?? ""} ORDER BY ts;
     ${daily("daily")} ${daily("viewed")}`,
  );
  yield* f.exec(["migrate", "generate", "sales"]);
  yield* f.exec(["migrate", "apply"]);
  const created = yield* f.exec(
    `backfill create job --view daily_mv ${options.create}`.split(" "),
  );
  const job = (action: string, url = f.url, failure?: RegExp, more = "") =>
    clickboxJson(
      [
        "backfill",
        action,
        "job",
        "--ingestion-paused",
        ...more.split(" ").filter(Boolean),
        f.migrations,
      ],
      url,
      failure,
      f.cwd,
    );
  return {
    ...f,
    created: created as { sql: string; verify: string },
    job,
    // Rows of the job in the journal, without what differs on each run.
    journaled: f.rows(
      `SELECT path, toString(phase) AS phase FROM ${f.backfills} ORDER BY path, phase`,
    ) as Effect.Effect<{ path: string; phase: string }[], unknown>,
    stored: f.rows(
      "SELECT day, toUInt32(sum(n)) AS n FROM daily GROUP BY day ORDER BY day",
    ),
  };
});

// A server in another time zone, for statements on a column without one. A
// real server changes its zone only when it restarts.
const zoned = (url: string, zone: string, reported = zone) =>
  Effect.map(
    proxy(url, {
      rules: [
        {
          match: /serverTimeZone\(\)|toDate\(ts\)/,
          fault: {
            rewrite: (sql) =>
              sql
                .replaceAll("serverTimeZone()", `'${reported}'`)
                .replaceAll("toDate(ts)", `toDate(ts, '${zone}')`),
          },
        },
      ],
    }),
    (server) => server.url,
  );

serverTests("Days of a backfill", (it) => {
  // Days around the two clock changes in New York in 2025. There, 9 March has 23
  // hours and 2 November has 25.
  const seasons = {
    spring: { from: "2025-03-07", to: "2025-03-12", start: 1741305600 },
    autumn: { from: "2025-10-31", to: "2025-11-05", start: 1761868800 },
  };
  const states = [
    "n SimpleAggregateFunction(sum, UInt64), total AggregateFunction(sum, Int32), ids AggregateFunction(uniqExact, UInt32)",
    "count() AS n, sumState(amount) AS total, uniqExactState(id) AS ids",
  ] as const;
  const newYork = "DateTime('America/New_York')";
  const named = "toDate(ts, 'America/New_York')";
  it.effect.each([
    [newYork, "toDate(ts)", "SummingMergeTree", "", "spring"],
    [newYork, "toDate(ts)", "SummingMergeTree", "", "autumn"],
    [newYork, "toDate(ts)", "MergeTree", "toYYYYMM(ts)", "autumn"],
    [
      "DateTime('Asia/Tokyo')",
      "toDate(ts)",
      "MergeTree",
      "toDate(ts)",
      "spring",
    ],
    [
      "DateTime('UTC')",
      "toDate(ts)",
      "AggregatingMergeTree",
      "toYYYYMMDD(ts)",
      "spring",
    ],
    ["DateTime", "toDate(ts)", "AggregatingMergeTree", "", "autumn"],
    ["DateTime", named, "AggregatingMergeTree", "", "spring"],
    ["DateTime('Asia/Tokyo')", named, "MergeTree", "", "autumn"],
  ] as const)(
    "copies %s by %s into %s like the view does, partitioned by '%s', in %s",
    ([column, key, engine, partition, season]) =>
      Effect.gen(function* () {
        const { from, to, start } = seasons[season];
        const range = `--from ${from} --to ${to}`;
        const f = yield* project({
          column,
          key,
          engine,
          partition: partition && "PARTITION BY " + partition,
          totals: engine === "AggregatingMergeTree" ? states : undefined,
          create:
            range +
            (partition
              ? " --strategy partition"
              : " --strategy range --batch-size 1"),
        });
        // Every half hour for a week, so some rows are outside the job.
        yield* f.command(
          `INSERT INTO sales SELECT toDateTime(${start} - 86400 + number * 1800, 'UTC'), number % 7, number % 7 - 3 FROM numbers(336)`,
        );
        yield* f.command("TRUNCATE TABLE daily");
        expect((yield* f.job("run")).state).toBe("verified");
        const totals =
          engine === "AggregatingMergeTree"
            ? "sum(n) AS n, sumMerge(total) AS total, uniqExactMerge(ids) AS ids"
            : "sum(n) AS n";
        const read = (table: string) =>
          f.rows(
            `SELECT day, ${totals} FROM ${table} WHERE day >= '${from}' AND day < '${to}' GROUP BY day ORDER BY day`,
          );
        const copied = yield* read("daily");
        expect(copied.length).toBe(5);
        expect(copied).toEqual(yield* read("viewed"));
        // The check fails for a missing and for a repeated day.
        const ok = Effect.map(
          f.rows(
            f.created.verify
              .replaceAll("{from:Date}", `toDate('${from}')`)
              .replaceAll("{to:Date}", `toDate('${to}')`),
          ),
          ([row]) => Boolean((row as { ok: unknown }).ok),
        );
        expect(yield* ok).toBe(true);
        yield* f.command(
          `INSERT INTO daily SELECT * FROM viewed WHERE day = toDate('${from}') + 2`,
        );
        expect(yield* ok).toBe(false);
        yield* f.command("TRUNCATE TABLE daily");
        yield* f.command(
          `INSERT INTO daily SELECT * FROM viewed WHERE day >= '${from}' AND day < toDate('${to}') - 1`,
        );
        expect(yield* ok).toBe(false);
      }),
  );

  const plain = {
    column: "DateTime",
    key: "toDate(ts)",
    create: "--from 2025-01-01 --to 2025-01-04 --strategy range --batch-size 1",
  };
  // The first two days have rows only at 12:00 UTC, which is the same day in
  // both zones. The last day has rows at every hour.
  const rows =
    "INSERT INTO sales SELECT toDateTime('2025-01-01 00:00:00', 'UTC') + number * 3600, number, 1 FROM numbers(72) WHERE number >= 48 OR number % 24 = 12";
  const filled = Effect.gen(function* () {
    const f = yield* project(plain);
    yield* f.command(rows);
    yield* f.command("TRUNCATE TABLE daily");
    return { ...f, utc: yield* zoned(f.url, "UTC") };
  });
  const changed =
    /time zone was UTC when this job started and is now Asia\/Tokyo.*Set it back and re(sume|verify)\. If you cannot, empty daily and create a new job under another name/;
  const days = [
    { day: "2025-01-01", n: 1 },
    { day: "2025-01-02", n: 1 },
  ];

  it.effect("stops if the server's time zone changes between two batches", () =>
    Effect.gen(function* () {
      const { job, utc, url, stored, journaled } = yield* filled;
      yield* job("run", utc, undefined, "--batches 2");
      const tokyo = yield* zoned(url, "Asia/Tokyo");
      yield* job("resume", tokyo, changed);
      expect(yield* stored).toEqual(days);
      expect(
        (yield* journaled).filter((e) => e.path.includes("/zone/")),
      ).toEqual([{ path: "job/v2/zone/UTC", phase: "accepted" }]);
      // With the old zone back, the job finishes with every row.
      expect((yield* job("resume", utc)).state).toBe("verified");
      expect(yield* stored).toEqual([...days, { day: "2025-01-03", n: 24 }]);
    }),
  );

  // Without days in its batches, a job copies the same rows in any time zone.
  it.effect("splits a view with days and another key by either of them", () =>
    Effect.gen(function* () {
      const { exec, file, command, rows, url, cwd, migrations } =
        yield* fixture;
      const view = (name: string) =>
        `CREATE TABLE ${name} (shop UInt32, day Date, sent Nullable(Date), n AggregateFunction(count), ids AggregateFunction(uniqExact, UInt32)) ENGINE = AggregatingMergeTree ORDER BY (shop, day, sent) SETTINGS allow_nullable_key = 1;
         CREATE MATERIALIZED VIEW ${name}_mv TO ${name} AS SELECT shop, toDate(ts) AS day, toDate(sent_at, 'Asia/Tokyo') AS sent, countState() AS n, uniqExactState(id) AS ids FROM shipped GROUP BY toDate(ts), shop, toDate(sent_at, 'Asia/Tokyo');`;
      yield* file(
        "schema/shipped.sql",
        `CREATE TABLE shipped (shop UInt32, ts DateTime, sent_at Nullable(DateTime('UTC')), id UInt32) ENGINE = MergeTree ORDER BY ts;
         ${view("by_shop")} ${view("by_day")} ${view("viewed")}`,
      );
      yield* exec(["migrate", "generate", "shipped"]);
      yield* exec(["migrate", "apply"]);
      const create = (view: string, options: string, failure?: RegExp) =>
        exec(
          `backfill create ${view} --view ${view}_mv --strategy range ${options}`.split(
            " ",
          ),
          failure,
        );
      const shops = "--from 0 --to 3 --batch-size 2";
      yield* create("by_shop", shops, /--range-column shop or day\./);
      yield* create("by_shop", shops + " --range-column ts", /ts is not\./);
      yield* create("by_shop", shops + " --range-column shop");
      yield* create(
        "by_day",
        "--from 2025-01-01 --to 2025-01-06 --batch-size 2 --range-column day",
      );
      yield* command(
        "INSERT INTO shipped SELECT number % 3, toDateTime('2025-01-01 00:00:00', serverTimeZone()) + number * 3600, if(number % 5 = 0, NULL, toDateTime('2025-01-01 02:00:00', 'UTC') + number * 3600), number % 11 FROM numbers(120)",
      );
      const read = (table: string) =>
        rows(
          `SELECT shop, day, sent, countMerge(n) AS n, uniqExactMerge(ids) AS ids FROM ${table} GROUP BY shop, day, sent ORDER BY shop, day, sent`,
        );
      const viewed = yield* read("viewed");
      expect(viewed.length).toBeGreaterThan(30);
      const server = yield* proxy(url);
      for (const table of ["by_shop", "by_day"]) {
        yield* command("TRUNCATE TABLE " + table);
        const before = server.sent(/serverTimeZone/).length;
        yield* clickboxJson(
          ["backfill", "run", table, "--ingestion-paused", migrations],
          server.url,
          undefined,
          cwd,
        );
        expect(yield* read(table)).toEqual(viewed);
        expect(server.sent(/serverTimeZone/).length > before).toBe(
          table === "by_day",
        );
      }
    }),
  );

  // Why the job has to compare the zones: without that, this passes.
  it.effect("would lose rows and still pass its check otherwise", () =>
    Effect.gen(function* () {
      const { job, utc, url, stored } = yield* filled;
      yield* job("run", utc, undefined, "--batches 2");
      const unnoticed = yield* zoned(url, "Asia/Tokyo", "UTC");
      expect((yield* job("resume", unnoticed)).state).toBe("verified");
      expect(yield* stored).toEqual([...days, { day: "2025-01-03", n: 15 }]);
    }),
  );

  // Reports another zone from the first statement that matches on.
  const changesAt = (url: string, from: RegExp, nth = 1) =>
    Effect.gen(function* () {
      let seen = 0;
      const server = yield* proxy(url, {
        rules: [
          {
            match: (r) => {
              if (from.test(r.sql)) seen++;
              return r.sql.includes("serverTimeZone()");
            },
            fault: {
              rewrite: (sql) =>
                sql.replace(
                  "serverTimeZone()",
                  seen >= nth ? "'Asia/Tokyo'" : "'UTC'",
                ),
            },
          },
        ],
      });
      return server;
    });

  it.effect("compares the time zone before each batch of a run", () =>
    Effect.gen(function* () {
      const { job, url, stored, journaled } = yield* filled;
      // After the first insert, during its check.
      const server = yield* changesAt(url, /^SELECT NOT EXISTS/);
      yield* job("run", server.url, changed);
      expect(yield* stored).toEqual(days.slice(0, 1));
      expect((yield* journaled).map((e) => e.path)).not.toContain(
        "job/v2/insert/1",
      );
    }),
  );

  it.effect("records an insert before it notices another time zone", () =>
    Effect.gen(function* () {
      const { job, utc, url, stored, journaled } = yield* filled;
      const server = yield* changesAt(url, /^INSERT INTO daily /);
      yield* job("run", server.url, changed);
      expect(yield* stored).toEqual(days.slice(0, 1));
      expect(yield* journaled).toEqual([
        { path: "job/v2/insert/0", phase: "started" },
        { path: "job/v2/insert/0", phase: "succeeded" },
        { path: "job/v2/zone/UTC", phase: "accepted" },
      ]);
      expect((yield* job("run", utc)).state).toBe("verified");
    }),
  );

  it.effect("compares the time zone before it reports success", () =>
    Effect.gen(function* () {
      const { job, utc, url, journaled } = yield* filled;
      const done = Effect.map(journaled, (all) =>
        all.some((e) => e.path === "job/verified"),
      );
      // Three batches have a check each. The fourth covers the whole job.
      const server = yield* changesAt(url, /^SELECT NOT EXISTS/, 4);
      yield* job("run", server.url, changed);
      expect(yield* done).toBe(false);
      // The zone is unknown if the last comparison gets no answer.
      let checks = 0;
      const lost = yield* proxy(url, {
        rules: [
          {
            match: (r) => {
              if (r.sql.startsWith("SELECT NOT EXISTS")) checks++;
              return checks > 0 && r.sql.includes("serverTimeZone()");
            },
            fault: "close",
          },
        ],
      });
      expect((yield* Effect.exit(job("run", lost.url)))._tag).toBe("Failure");
      expect(checks).toBe(1);
      expect(yield* done).toBe(false);
      expect((yield* job("run", utc)).state).toBe("verified");
    }),
  );

  it.effect("compares the time zone before it verifies a job again", () =>
    Effect.gen(function* () {
      const { job, utc, url, addMigration, exec, journaled } = yield* filled;
      yield* job("run", utc);
      yield* addMigration("note", "ALTER TABLE sales ADD COLUMN note UInt8");
      yield* exec(["migrate", "apply"]);
      const tokyo = yield* zoned(url, "Asia/Tokyo", "Asia/Tokyo");
      yield* job("reverify", tokyo, changed);
      expect(
        (yield* journaled).some((e) => e.path.includes("/reverified/")),
      ).toBe(false);
      expect((yield* job("reverify", utc)).state).toBe("verified");
    }),
  );

  it.effect("starts no batch before the journal shows the time zone", () =>
    Effect.gen(function* () {
      const { job, utc, url, stored, journaled } = yield* filled;
      const zone = /_backfills[^]*v2\/zone\//;
      const denied = yield* proxy(url, {
        rules: [
          {
            match: zone,
            fault: { status: 500, body: "Code: 999. DB::Exception: no" },
          },
        ],
      });
      expect((yield* Effect.exit(job("run", denied.url)))._tag).toBe("Failure");
      expect(denied.sent(/^INSERT INTO daily /)).toEqual([]);
      // The row arrives, but its answer does not.
      const lost = yield* proxy(url, {
        rules: [{ match: zone, fault: "loseResponse" }],
      });
      yield* Effect.exit(job("run", lost.url));
      expect(yield* stored).toEqual([]);
      expect(lost.sent(/^INSERT INTO daily /)).toEqual([]);
      expect(
        (yield* journaled).every((e) => e.path.startsWith("job/v2/zone/")),
      ).toBe(true);
      expect((yield* job("run", utc)).state).toBe("verified");
    }),
  );

  it.effect.each(["a second time zone", "no time zone"])(
    "blocks a job with %s in its journal",
    (which) =>
      Effect.gen(function* () {
        const { job, utc, backfills, command, stored } = yield* filled;
        yield* job("run", utc, undefined, "--batches 1");
        if (which === "no time zone")
          yield* command(
            `ALTER TABLE ${backfills} DELETE WHERE path LIKE '%/zone/%' SETTINGS mutations_sync = 1`,
          );
        else
          yield* command(
            `INSERT INTO ${backfills} SELECT * REPLACE ('job/v2/zone/Asia/Tokyo' AS path, toString(generateUUIDv4()) AS attempt) FROM ${backfills} WHERE path LIKE '%/zone/%'`,
          );
        yield* job("resume", utc, /does not show one time zone/);
        expect(yield* stored).toEqual(days.slice(0, 1));
      }),
  );

  it.effect.each([
    ["DateTime('UTC')", "toDate(ts)"],
    ["DateTime", "toDate(ts, 'UTC')"],
  ] as const)("does not depend on the server for %s by %s", ([column, key]) =>
    Effect.gen(function* () {
      const { job, url, command, journaled } = yield* project({
        ...plain,
        column,
        key,
      });
      yield* command(rows);
      yield* command("TRUNCATE TABLE daily");
      const server = yield* proxy(url);
      yield* job("run", server.url);
      expect(server.sent(/serverTimeZone/)).toEqual([]);
      expect(yield* journaled).toEqual([
        ...[0, 1, 2].map((n) => ({
          path: "job/v2/check/" + n,
          phase: "verified",
        })),
        ...[0, 1, 2].flatMap((n) =>
          ["started", "succeeded"].map((phase) => ({
            path: "job/v2/insert/" + n,
            phase,
          })),
        ),
        { path: "job/verified", phase: "verified" },
      ]);
    }),
  );

  // A column without a time zone must follow the server, whoever inserts. If
  // the session decided, a view and a job could disagree about a day.
  it.effect.skipIf(!createUsers)(
    "reads toDate of a DateTime in the server's time zone for every session",
    () =>
      Effect.gen(function* () {
        const { url, name, client: admin } = yield* database;
        const user = userName();
        // 23:30 and 00:30 around midnight on the server. In the user's zone,
        // both are on the same day.
        const [{ zone, before, after }] = (yield* Effect.promise(() =>
          admin
            .query({
              query: `SELECT serverTimeZone() AS zone,
                toUnixTimestamp(toDateTime('2025-03-03 23:30:00', serverTimeZone())) AS before,
                toUnixTimestamp(toDateTime('2025-03-04 00:30:00', serverTimeZone())) AS after`,
              format: "JSONEachRow",
            })
            .then((r) => r.json()),
        )) as [{ zone: string; before: number; after: number }];
        const other = zone === "Asia/Tokyo" ? "America/New_York" : "Asia/Tokyo";
        const run = (query: string) =>
          Effect.tryPromise(() => admin.command({ query }));
        yield* Effect.acquireRelease(
          run(
            `CREATE USER ${user} IDENTIFIED BY 'clickbox' SETTINGS session_timezone = '${other}'`,
          ),
          () => Effect.orDie(run(`DROP USER IF EXISTS ${user}`)),
        );
        yield* run(`GRANT SELECT, INSERT ON ${name}.* TO ${user}`);
        const target = new URL(url);
        target.username = user;
        target.password = "clickbox";
        const session = yield* Effect.acquireRelease(
          Effect.sync(() => createClient({ url: target.href })),
          (c) => Effect.promise(() => c.close()),
        );
        const query = (
          sql: string,
          query_params: Record<string, string> = {},
          enable_analyzer: 0 | 1 = 1,
        ) =>
          Effect.promise(() =>
            session
              .query({
                query: sql,
                query_params,
                format: "JSONEachRow",
                clickhouse_settings: { enable_analyzer },
              })
              .then((r) => r.json()),
          );
        // The user's setting is in force.
        expect(yield* query("SELECT timezone() AS zone")).toEqual([
          { zone: other },
        ]);
        yield* run(
          "CREATE TABLE src (ts DateTime, id UInt32) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY ts",
        );
        for (const table of ["viewed", "copied"])
          yield* run(
            `CREATE TABLE ${table} (day Date, n UInt64) ENGINE = SummingMergeTree ORDER BY day`,
          );
        yield* run(
          "CREATE MATERIALIZED VIEW mv TO viewed AS SELECT toDate(ts) AS day, count() AS n FROM src GROUP BY day",
        );
        const rows = [before, after];
        yield* Effect.promise(() =>
          session.command({
            query: `INSERT INTO src SELECT toDateTime(arrayJoin([${rows.join(", ")}])), 1`,
          }),
        );
        for (const async_insert of [0, 1] as const)
          yield* Effect.promise(() =>
            session.insert({
              table: "src",
              values: rows.map((ts) => ({ ts, id: 2 })),
              format: "JSONEachRow",
              clickhouse_settings: { async_insert, wait_for_async_insert: 1 },
            }),
          );
        const days = [
          { day: "2025-03-03", n: 3 },
          { day: "2025-03-04", n: 3 },
        ];
        const stored = (table: string) =>
          query(
            `SELECT day, toUInt32(sum(n)) AS n FROM ${table} GROUP BY day ORDER BY day`,
          );
        expect(yield* stored("viewed")).toEqual(days);
        const source =
          "SELECT toDate(ts), count() FROM src WHERE toDate(ts) >= {from:Date} AND toDate(ts) < {to:Date} GROUP BY toDate(ts)";
        const range = { from: "2025-03-03", to: "2025-03-04" };
        yield* Effect.promise(() =>
          session.command({
            query: `INSERT INTO copied ${source}`,
            query_params: range,
          }),
        );
        expect(yield* stored("copied")).toEqual(days.slice(0, 1));
        const copied =
          "SELECT day, sum(n) FROM copied WHERE day >= {from:Date} AND day < {to:Date} GROUP BY day";
        for (const analyzer of [0, 1] as const)
          expect(
            yield* query(
              `SELECT NOT EXISTS (${source} EXCEPT ALL ${copied}) AND NOT EXISTS (${copied} EXCEPT ALL ${source}) AS ok`,
              range,
              analyzer,
            ),
          ).toEqual([{ ok: 1 }]);
      }),
  );
});
