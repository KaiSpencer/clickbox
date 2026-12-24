import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { compareDefinitions } from "../src/backfill/checked.ts";
import type { Checked } from "../src/backfill/ranges.ts";
import { readJob, scaffoldJob } from "../src/backfill.ts";
import { reconstruct, type Snapshot } from "../src/schema.ts";
import { load } from "../src/source.ts";

const events =
  "CREATE TABLE events (id UInt32, day Date, amount Int32, label LowCardinality(String)) ENGINE = MergeTree ORDER BY id;";
const totals =
  "CREATE TABLE totals (id UInt32, n UInt64) ENGINE = MergeTree ORDER BY id;";
const view =
  "CREATE MATERIALIZED VIEW totals_mv TO totals AS SELECT id, count() AS n FROM events GROUP BY id;";
const summed =
  "CREATE MATERIALIZED VIEW totals_mv TO totals AS SELECT id, sum(amount) AS n FROM events GROUP BY id;";
const requires = "20270101000000_init";

const project = Effect.fn(function* (sql: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const root = join(dir, "migrations");
  const migrate = Effect.fn(function* (id: string, text: string) {
    yield* fs.makeDirectory(join(root, id), { recursive: true });
    yield* fs.writeFileString(join(root, id, "migration.sql"), text);
  });
  yield* migrate(requires, sql);
  const created = yield* scaffoldJob(
    root,
    "job",
    "totals_mv",
    0,
    8,
    4,
    "range",
  );
  const job = yield* readJob(root, "job");
  const compare = Effect.fn(function* (
    checked: Checked = job.checked!,
    when: "start" | "resume" | "reverify" = "start",
    edit: (expected: Snapshot) => Snapshot = (expected) => expected,
  ) {
    const steps = yield* load(root);
    const expected = edit(yield* reconstruct(steps, undefined, root));
    return yield* compareDefinitions(
      "job",
      job.spec,
      checked,
      expected,
      steps,
      when,
    ).pipe(
      Effect.catch((e) => Effect.succeed("reason" in e ? e.reason : String(e))),
    );
  });
  return { fs, dir, root, migrate, created, job, compare };
});
// What another version of the embedded engine could print.
const respell = (sql: string) =>
  sql
    .replace(/^CREATE TABLE/, "create  table")
    .replace(/^CREATE MATERIALIZED VIEW/, "create\nmaterialized  view")
    .replace(" ENGINE = ", "\nENGINE=");
const respelled = ({ source, destination, view }: Checked): Checked => ({
  source: respell(source),
  destination: respell(destination),
  view: respell(view),
});

const accepted: Record<string, string> = {
  plain: events + totals + view,
  "a definer":
    events +
    totals +
    view.replace(
      "TO totals",
      "TO totals DEFINER = default SQL SECURITY DEFINER",
    ),
  "SQL SECURITY NONE":
    events + totals + view.replace("TO totals", "TO totals SQL SECURITY NONE"),
  "a declared column list":
    events +
    totals +
    view.replace("TO totals", "TO totals (id UInt32, n UInt64)"),
  "columns that ClickHouse computes, codecs, indexes and a TTL":
    `CREATE TABLE events (id UInt32 CODEC(Delta, ZSTD(3)), day Date DEFAULT toDate('2026-01-01') COMMENT 'it''s', twice UInt64 MATERIALIZED id * 2, amount Int32, big UInt64 DEFAULT 18446744073709551615, INDEX i amount TYPE minmax GRANULARITY 2) ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY id TTL day + INTERVAL 1 YEAR SETTINGS index_granularity = 1024;` +
    totals +
    view,
  "states and a summing table with an expression key":
    events +
    `CREATE TABLE totals (id UInt32, n AggregateFunction(count), mean AggregateFunction(avg, Int32), users AggregateFunction(uniqExact, LowCardinality(String))) ENGINE = AggregatingMergeTree ORDER BY id;
       CREATE MATERIALIZED VIEW totals_mv TO totals AS SELECT id, countState() AS n, avgState(amount) AS mean, uniqExactState(label) AS users FROM events GROUP BY id;`,
  "Memory tables":
    events.replace("MergeTree ORDER BY id", "Memory") +
    totals.replace("MergeTree ORDER BY id", "Memory") +
    view,
  "a source that another view fills":
    events.replace("events", "raw") +
    events +
    "CREATE MATERIALIZED VIEW events_mv TO events AS SELECT * FROM raw;" +
    totals +
    view,
  "a view and tables that were altered":
    events +
    totals.replace("n UInt64", "n Int64") +
    view.replace("count()", "sum(id)").replace("sum(id)", "sum(amount)") +
    "ALTER TABLE events ADD COLUMN extra String DEFAULT 'x';" +
    "ALTER TABLE totals_mv MODIFY QUERY SELECT id, sum(amount) AS n FROM events GROUP BY id;",
};
it.layer(platform)((it) => {
  it.effect.each(Object.entries(accepted))(
    "accepts an unchanged job, also in another spelling: %s",
    ([, sql]) =>
      Effect.gen(function* () {
        const { compare, job } = yield* project(sql);
        expect(yield* compare()).toBe("totals_mv");
        const other = respelled(job.checked!);
        expect(other).not.toEqual(job.checked);
        expect(yield* compare(other)).toBe("totals_mv");
        expect(yield* compare(other, "resume")).toBe("totals_mv");
        expect(yield* compare(other, "reverify")).toBe("totals_mv");
      }),
    60_000,
  );

  it.effect("refuses a filter by a column whose value can change", () =>
    Effect.gen(function* () {
      const filtered = (column: string) =>
        project(
          events +
            totals +
            `ALTER TABLE events ADD COLUMN extra ${column};` +
            view.replace("GROUP BY", "WHERE extra = 1 GROUP BY"),
        );
      yield* filtered("UInt8 DEFAULT 1");
      expect(
        yield* Effect.flip(filtered("UInt8 DEFAULT rand() % 2")),
      ).toMatchObject({ reason: expect.stringMatching(/extra/) });
    }),
  );

  it.effect("refuses a filter in a job without a version", () =>
    Effect.gen(function* () {
      const { fs, dir, root } = yield* project(events + totals + view);
      const spec = {
        source: "events",
        destination: "totals",
        from: 0,
        to: 8,
        batchSize: 4,
        note: "Earlier versions ignored other fields too.",
      };
      const json = join(dir, "backfills/job/backfill.json");
      yield* fs.writeFileString(json, JSON.stringify(spec));
      const { revision } = (yield* readJob(root, "job")) as {
        revision: string;
      };
      const { note: _, ...known } = spec;
      yield* fs.writeFileString(json, JSON.stringify(known));
      expect(yield* readJob(root, "job")).toMatchObject({ revision });
      for (const filter of ["amount > 5", null]) {
        yield* fs.writeFileString(json, JSON.stringify({ ...spec, filter }));
        expect(yield* Effect.flip(readJob(root, "job"))).toMatchObject({
          reason: expect.stringMatching(
            /Only clickbox backfill create can write a job with "filter"/,
          ),
        });
      }
    }),
  );

  // Each edit gets the text of a file and returns the new one.
  const where = "label != '\\xFF' AND amount > 5";
  const wider = (text: string) => text.replaceAll("> 5", "> 4");
  const none = (text: string) =>
    text.replaceAll(/ AND \(`?label`? [^)]*\)/g, "");
  it.effect.each<
    [string, Partial<Record<"json" | "sql" | "verify", typeof wider>>, RegExp?]
  >([
    ["nothing", {}],
    [
      "only spaces",
      { sql: (s) => s.replaceAll("\n", "\n  "), verify: (s) => s + "\n" },
    ],
    ["backfill.json", { json: (s) => s.replace("> 5", "> 4") }, /range|WHERE/],
    ["backfill.sql", { sql: wider }, /range|WHERE/],
    ["verify.sql", { verify: wider }, /do not agree on the WHERE/],
    [
      "a verify.sql that always passes",
      { verify: () => "SELECT {from:UInt64} < {to:UInt64} AS ok" },
      /do not agree on the WHERE/,
    ],
    [
      "one of the two reads in verify.sql",
      { verify: (s) => s.replace("> 5", "> 4") },
      /do not agree on the WHERE/,
    ],
    [
      "all files, but not the definition of the view",
      {
        json: (s) => s.replace('> 5",', '> 4",'),
        sql: wider,
        verify: wider,
      },
      /do not agree on the WHERE/,
    ],
    [
      "the definition of the view",
      { json: (s) => s.replace(/(AS SELECT .*)> 5/, "$1> 4") },
      /do not agree on the WHERE/,
    ],
    [
      "a job without the filter",
      {
        json: (s) => {
          const { filter: _, ...spec } = JSON.parse(s);
          return JSON.stringify(spec);
        },
        sql: none,
        verify: none,
      },
      /do not agree on the WHERE/,
    ],
    [
      "a job without the definitions",
      {
        json: (s) => {
          const { checked: _, ...spec } = JSON.parse(s);
          return JSON.stringify(spec);
        },
      },
      /Only clickbox backfill create can write a job with "filter"/,
    ],
  ])("reads a job with a filter after a change to %s", ([, edits, reason]) =>
    Effect.gen(function* () {
      const { fs, dir, root, job } = yield* project(
        events + totals + view.replace("GROUP BY", `WHERE ${where} GROUP BY`),
      );
      expect(job.spec).toMatchObject({
        filter: "label != '\\xFF' AND amount > 5",
      });
      for (const [kind, edit] of Object.entries(edits)) {
        const path = join(
          dir,
          "backfills/job",
          kind === "verify" ? "verify.sql" : "backfill." + kind,
        );
        const text = yield* fs.readFileString(path);
        const next = edit(text);
        expect(next).not.toBe(text);
        yield* fs.writeFileString(path, next);
      }
      const read = readJob(root, "job");
      if (!reason) return expect((yield* read).sql).toContain("label");
      expect(yield* Effect.flip(read)).toMatchObject({
        reason: expect.stringMatching(reason),
      });
    }),
  );

  it.effect("names what changed, and in which migration", () =>
    Effect.gen(function* () {
      const p = yield* project(
        events + totals.replace("n UInt64", "n Int64") + summed,
      );
      yield* p.migrate(
        "20270102000000_query",
        "ALTER TABLE totals_mv MODIFY QUERY SELECT id, min(amount) AS n FROM events GROUP BY id;",
      );
      yield* p.migrate(
        "20270103000000_other",
        "CREATE TABLE other (id UInt8) ENGINE = Memory;",
      );
      for (const checked of [p.job.checked!, respelled(p.job.checked!)]) {
        const first = yield* p.compare(checked);
        expect(first).toMatch(
          /^totals_mv changed after this job was created, in 20270102000000_query\. .*new database.*remove "checked"/,
        );
        const later = yield* p.compare(checked, "resume");
        expect(later).toMatch(/^totals_mv changed .*Restore the definition/);
        expect(later).not.toMatch(/"checked"|remove/);
      }
      yield* p.migrate(
        "20270104000000_tables",
        "ALTER TABLE events ADD COLUMN extra UInt8; ALTER TABLE totals MODIFY TTL toDate(id) + INTERVAL 1 DAY;",
      );
      expect(yield* p.compare()).toMatch(
        /^events, totals and totals_mv changed after this job was created, in 20270102000000_query and 20270104000000_tables\./,
      );
      // The journal's fingerprint covers the tables by then.
      yield* p.migrate(
        "20270105000000_back",
        "ALTER TABLE totals_mv MODIFY QUERY SELECT id, sum(amount) AS n FROM events GROUP BY id;",
      );
      expect(yield* p.compare(undefined, "resume")).toBe("totals_mv");
    }),
  );

  it.effect("keeps every digit of a number", () =>
    Effect.gen(function* () {
      const p = yield* project(
        events.replace(
          "amount Int32",
          "amount Int32, big UInt64 DEFAULT 9007199254740993",
        ) +
          totals +
          view,
      );
      const checked = respelled(p.job.checked!);
      expect(yield* p.compare(checked)).toBe("totals_mv");
      expect(
        yield* p.compare({
          ...checked,
          source: checked.source.replace(
            "9007199254740993",
            "9007199254740992",
          ),
        }),
      ).toMatch(/^events changed/);
    }),
  );

  it.effect("runs nothing but the three expected definitions", () =>
    Effect.gen(function* () {
      const p = yield* project(events + totals + view);
      const checked = p.job.checked!;
      const compare = (change: Partial<Checked>) =>
        p.compare({ ...checked, ...change });
      for (const [change, reason] of [
        [
          { source: checked.source + " DROP TABLE totals" },
          /Expected one CREATE/,
        ],
        [{ source: "" }, /Cannot read|Expected one CREATE/],
        [{ source: "DROP TABLE events" }, /Expected CREATE TABLE events/],
        [{ source: checked.destination }, /Expected CREATE TABLE events/],
        [{ source: "nonsense (" }, /Cannot read|Expected/],
        [
          { source: "CREATE TABLE events (id UInt32) ENGINE = File(CSV)" },
          /cannot compare/,
        ],
        [
          {
            source:
              "CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id AS SELECT * FROM url('http://127.0.0.1:1', CSV, 'id UInt32')",
          },
          /cannot compare/,
        ],
        [
          {
            source: checked.source.replace(
              "`amount` Int32",
              "`amount` Int32 DEFAULT length(file('/etc/passwd'))",
            ),
          },
          /cannot compare/,
        ],
        [{ view: checked.source }, /Expected a view that writes to totals/],
        [
          { view: checked.view.replace("TO totals", "TO events") },
          /Expected a view that writes to totals/,
        ],
        [
          { view: checked.view.replace("FROM events", "FROM totals") },
          /cannot compare/,
        ],
        [
          {
            view: checked.view.replace(
              "FROM events",
              "FROM events WHERE id IN (SELECT id FROM url('http://127.0.0.1:1', CSV, 'id UInt32'))",
            ),
          },
          /cannot compare/,
        ],
      ] as const) {
        const message = yield* compare(change);
        expect(message, JSON.stringify(change)).toMatch(reason);
        expect(message).toMatch(/Clickbox cannot compare the definitions/);
        expect(message).toMatch(/remove "checked"/);
        // Refused before the embedded engine saw it.
        expect(message).not.toMatch(/Schema replay failed/);
      }
      // Bytes that are not UTF-8 are compared too.
      expect(
        yield* p.compare(checked, "start", (expected) =>
          expected.map((t) =>
            t.name === "events"
              ? { ...t, sql: t.sql.replace(/;?$/, " COMMENT '\\xFF'") }
              : t,
          ),
        ),
      ).toMatch(/^events changed/);
    }),
  );

  it.effect("refuses the definition of a view that reads another table", () =>
    Effect.gen(function* () {
      const p = yield* project(
        events +
          totals +
          view +
          events.replace("events", "others") +
          view.replace("totals_mv", "others_mv").replace("events", "others"),
      );
      const steps = yield* load(p.root);
      const other = (yield* reconstruct(steps, undefined, p.root)).find(
        (t) => t.name === "others_mv",
      )!.sql;
      const checked = { ...p.job.checked!, view: other };
      expect(yield* p.compare(checked)).toMatch(
        /others_mv is not a view from events to totals/,
      );
      expect(yield* p.compare(respelled(checked))).toMatch(
        /Expected a view that reads events/,
      );
    }),
  );

  // The engine prints ORDER BY (id, async) without quotes, which admission
  // cannot read.
  it.effect("accepts an unchanged job with a name that is a keyword", () =>
    Effect.gen(function* () {
      const p = yield* project(
        "CREATE TABLE events (id UInt32, `async` UInt8) ENGINE = MergeTree ORDER BY (id, `async`);" +
          totals +
          view,
      );
      expect(yield* p.compare()).toBe("totals_mv");
      expect(yield* p.compare(undefined, "resume")).toBe("totals_mv");
    }),
  );

  it.effect("asks to create the job again after a change", () =>
    Effect.gen(function* () {
      const p = yield* project(events + totals + view);
      yield* p.migrate(
        "20270102000000_ttl",
        "ALTER TABLE totals MODIFY TTL toDate(id) + INTERVAL 100 YEAR;",
      );
      expect(yield* p.compare()).toMatch(
        /Delete backfills\/job and create the job again/,
      );
    }),
  );

  it.effect("compares definitions with bytes that are not UTF-8", () =>
    Effect.gen(function* () {
      const p = yield* project(
        events.replace("ORDER BY id", "ORDER BY id COMMENT '\\xFF'") +
          totals +
          view,
      );
      const { checked } = p.job;
      expect(checked!.source).toContain("COMMENT '\\xFF'");
      expect(yield* p.compare()).toBe("totals_mv");
      expect(
        yield* p.compare({
          ...checked!,
          source: checked!.source.replace("xFF", "xFE"),
        }),
      ).toMatch(/^events changed/);
    }),
  );
});
