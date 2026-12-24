import { readFileSync } from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Database, DatabaseError } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { unfinished } from "./backfill.ts";
import { safeSettings, unfiltered } from "./settings.ts";
import { checkVisible, ExactJournals, jobJournal } from "./journal.ts";
import { rebuildsIn } from "./model.ts";
import type { Event } from "./plan.ts";
import { partitionParts, rangeColumn } from "./rebuild.ts";
import { computedOnInsert } from "./rehearsal.ts";
import { load } from "./source.ts";
import { validateDeployment } from "./validate.ts";

const history = Effect.fn(function* (migration: string, before = events) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  for (const [dir, sql] of [
    ["20260101000000_events", before],
    ["20260102000000_rebuild", migration],
  ] as const) {
    yield* fs.makeDirectory(root + "/" + dir);
    yield* fs.writeFileString(root + "/" + dir + "/migration.sql", sql);
  }
  const steps = yield* load(root);
  yield* validateDeployment(steps);
  return steps;
});
const events =
  "CREATE TABLE events (id UInt32, d Date, m UInt32 MATERIALIZED id + 1, a UInt32 ALIAS id) ENGINE=MergeTree PARTITION BY d ORDER BY id";
const create = events
  .replace("events", "events_new")
  .replace("BY id", "BY (d, id)");
const setting = "SETTINGS insert_allow_materialized_columns = 1 ";
const copy = `INSERT INTO events_new (id, d, \`m\`) ${setting}SELECT id, d, m FROM events`;
const swap = "EXCHANGE TABLES events AND events_new";
const rename = "RENAME TABLE events_new TO events_old";
const statements = (...sql: string[]) => sql.join(";\n") + ";";

it.layer(NodeServices.layer)("rebuild migrations", (it) => {
  it.effect("finds the four statements", () =>
    Effect.gen(function* () {
      const steps = yield* history(statements(create, copy, swap, rename));
      expect(rebuildsIn(steps)).toMatchObject([
        {
          migration: "20260102000000_rebuild",
          table: "events",
          fresh: "events_new",
          old: "events_old",
        },
      ]);
    }),
  );

  it.effect("copies columns with a dot in their names", () =>
    Effect.gen(function* () {
      const dotted = "d Date, `n.x` Array(String), `n.y` Array(UInt8)";
      const steps = yield* history(
        statements(
          create.replace("d Date", dotted),
          copy
            .replace("(id, d", "(id, d, `n.x`, `n.y`")
            .replace("id, d, m", "id, d, `n.x`, `n.y`, m"),
          swap,
          rename,
        ),
        events.replace("d Date", dotted),
      );
      expect(rebuildsIn(steps)).toHaveLength(1);
    }),
  );

  const exact = /has exactly these statements/;
  it.effect.each<readonly [string, string[], RegExp, string?]>([
    ["no swap", [create, copy], exact],
    ["no rename", [create, copy, swap], exact],
    [
      "the names of the swap in the other order",
      [create, copy, "EXCHANGE TABLES events_new AND events", rename],
      exact,
    ],
    [
      "something after it",
      [
        create,
        copy,
        swap,
        rename,
        "CREATE TABLE x (id UInt8) ENGINE=MergeTree ORDER BY id",
      ],
      exact,
    ],
    [
      "a new version of a view after it",
      [
        create,
        copy,
        swap,
        rename,
        "CREATE OR REPLACE VIEW v AS SELECT id FROM events",
      ],
      exact,
      events + ";\nCREATE VIEW v AS SELECT id FROM events",
    ],
    [
      "a table that can be there already",
      [create.replace("TABLE", "TABLE IF NOT EXISTS"), copy, swap, rename],
      /must create events_new itself/,
    ],
    [
      "a name that another table had",
      [create, copy, swap, rename],
      /events_new was the name of another table/,
      events + ";\n" + create + ";\nRENAME TABLE events_new TO other",
    ],
    [
      "a condition",
      [create, copy + " WHERE id > 1", swap, rename],
      /SETTINGS|literal VALUES/,
    ],
    [
      "columns in another order",
      [create, copy.replace("SELECT id, d", "SELECT d, id"), swap, rename],
      /SETTINGS|literal VALUES/,
    ],
    [
      "a missing column",
      [
        create,
        "INSERT INTO events_new (id, d) SELECT id, d FROM events",
        swap,
        rename,
      ],
      /m is missing/,
    ],
    [
      "values that ClickHouse would compute again",
      [create, copy.replace(setting, ""), swap, rename],
      /insert_allow_materialized_columns = 1 before SELECT/,
    ],
    [
      "another setting",
      [create, copy.replace("= 1", "= 0"), swap, rename],
      /SETTINGS/,
    ],
    [
      "another type",
      [create.replace("d Date", "d String"), copy, swap, rename],
      /cannot change columns.*d is different/,
    ],
    [
      "a new column",
      [create.replace("d Date", "d Date, n UInt8"), copy, swap, rename],
      /cannot add a column/,
    ],
    [
      "a larger type in the partition key",
      [create.replace("id UInt32,", "id UInt64,"), copy, swap, rename],
      /id is in the partition key/,
      events.replace("BY d", "BY (d, id % 2)"),
    ],
    [
      "a TTL",
      [create + " TTL d + INTERVAL 1 DAY", copy, swap, rename],
      /does not support a TTL/,
    ],
    [
      "fields that it cannot name",
      [
        create.replace("d Date", "d Date, n Nested(x String, y UInt8)"),
        copy
          .replace("(id, d", "(id, d, `n.x`")
          .replace("id, d, m", "id, d, `n.x`, m"),
        swap,
        rename,
      ],
      /does not support Nested columns such as n/,
      events.replace("d Date", "d Date, n Nested(x String, y UInt8)"),
    ],
    [
      "another engine",
      [create.replace("=MergeTree", "=ReplacingMergeTree"), copy, swap, rename],
      /only two MergeTree tables/,
    ],
  ])("refuses %s", ([, sql, message, before]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(history(statements(...sql), before));
      expect(String("reason" in error ? error.reason : error)).toMatch(message);
    }),
  );
});

it.live("does not take new rows of a journal for a hidden one", () =>
  Effect.gen(function* () {
    // One row is hidden, and one arrives after every look.
    let looks = 0;
    const rows = (_: string, params: Record<string, unknown> = {}) =>
      Effect.sync(() => {
        const total = 10 + looks++;
        const visible = total - 1;
        const result =
          params.earlier === undefined
            ? total === visible
            : visible >= Number(params.earlier);
        return [{ total: String(total), result: result ? 1 : 0 }];
      });
    const look = (exact: boolean) =>
      checkVisible("clickbox.backfills").pipe(
        Effect.provideService(ExactJournals, exact),
        Effect.provideService(Database, {
          rows,
          command: () => Effect.void,
          append: () => Effect.void,
        }),
      );
    yield* look(false);
    looks = 0;
    const error = yield* Effect.flip(look(true));
    expect(String("reason" in error ? error.reason : error)).toMatch(
      /Cannot verify complete journal visibility/,
    );
  }),
);

it.live("finds a policy that comes while it reads a journal", () =>
  Effect.gen(function* () {
    let hidden = false;
    const read = (policy: boolean) =>
      jobJournal(crypto.randomUUID()).read.pipe(
        Effect.provideService(ExactJournals, true),
        Effect.provideService(Database, {
          rows: (sql) =>
            Effect.sync(() => {
              if (sql.startsWith("EXISTS")) return [{ result: 1 }];
              if (sql.includes("total_rows"))
                return [{ total: "1", result: hidden ? 0 : 1 }];
              if (!sql.includes("AS events FROM")) return [];
              hidden = policy;
              return [{ filter: "", n: "0", events: [] }];
            }),
          command: () => Effect.void,
          append: () => Effect.void,
        }),
      );
    expect(yield* read(false)).toEqual([]);
    const error = yield* Effect.flip(read(true));
    expect(String("reason" in error ? error.reason : error)).toMatch(
      /Cannot verify complete journal visibility/,
    );
  }),
);

it.effect("stops if a journal does not return its whole history", () =>
  Effect.gen(function* () {
    const read = (answer: unknown[]) =>
      jobJournal(crypto.randomUUID()).read.pipe(
        Effect.provideService(Database, {
          rows: (sql) =>
            Effect.sync(() => {
              if (sql.startsWith("EXISTS")) return [{ result: 1 }];
              if (sql.includes("total_rows"))
                return [{ total: "2", result: 1 }];
              return sql.includes("AS events FROM") ? answer : [];
            }),
          command: () => Effect.void,
          append: () => Effect.void,
        }),
        Effect.flip,
        Effect.map((error) => String("reason" in error ? error.reason : error)),
      );
    const event = ["a", "d", "1", "started", ""];
    expect(yield* read([{ filter: "", n: "2", events: [event] }])).toMatch(
      /returned only 1 of 2 rows/,
    );
    expect(yield* read([])).toMatch(/Set filter = '' for this user/);
  }),
);

it.effect("takes the parts of a partition key", () =>
  Effect.gen(function* () {
    const count = (key: string) =>
      Effect.map(partitionParts(key), (parts) => parts.length);
    expect(yield* partitionParts("(a, id % 2)")).toEqual([
      "tupleElement((a, id % 2), 1)",
      "tupleElement((a, id % 2), 2)",
    ]);
    for (const key of ["toYYYYMM(ts)", "(a + b) % (c)"])
      expect(yield* partitionParts(key)).toEqual([key]);
    expect(yield* count("")).toBe(0);
    expect(yield* count("tuple()")).toBe(0);
    expect(yield* count("tuple(a)")).toBe(1);
    expect(yield* count("(a, concat(')', b))")).toBe(2);
    expect(yield* count("(a, concat('😀', b))")).toBe(2);
    expect(yield* Effect.flip(partitionParts("a b c"))).toMatchObject({
      reason: "Cannot read this key.",
    });
  }),
);
it("splits only on a plain first column with a simple type", () => {
  const range = (sortingKey: string, type: string) =>
    rangeColumn({
      sortingKey,
      columns: [{ name: "a", type, kind: "", value: "" }],
    })?.bound(7n);
  expect(range("a, b", "Int64")).toBe("7");
  expect(range("`a`", "Date")).toBe("toDate(7)");
  expect(range("a", "DateTime('UTC')")).toBe("toDateTime(7)");
  for (const [key, type] of [
    ["a", "DateTime64(3)"],
    ["a", "String"],
    ["a", "Nullable(Int64)"],
    ["a DESC", "Int64"],
    ["cityHash64(a)", "Int64"],
    ["", "Int64"],
  ] as const)
    expect(range(key, type)).toBeUndefined();
});

it("reads the time zone in the history of a job", () => {
  const event = (path: string, phase: Event["phase"]) => ({
    path: "daily/" + path,
    phase,
    attempt: path.startsWith("v2/zone/") ? "v2/insert/0" : path,
    digest: "a:b:c",
  });
  const copied = [
    event("v2/zone/Asia/Tokyo", "accepted"),
    event("v2/insert/0", "started"),
    event("v2/insert/0", "succeeded"),
    event("v2/check/0", "verified"),
  ];
  expect(unfinished(copied)).toEqual(["daily"]);
  expect(unfinished(copied.slice(0, 2))).toEqual(["daily"]);
  // Like a job without any row, it has not started.
  expect(unfinished(copied.slice(0, 1))).toEqual([]);
  expect(unfinished([...copied, event("verified", "verified")])).toEqual([]);
});

it("counts a closed copy as finished only if no insert is open", () => {
  const job = "rebuild:20260102000000_rebuild:u";
  const event = (path: string, phase: Event["phase"], attempt = path) => ({
    path: job + "/" + path,
    phase,
    attempt,
    digest: "a:b:c",
  });
  const closed = event("closed", "accepted");
  const first = [
    event("v2/insert/0", "started"),
    event("v2/insert/0", "succeeded"),
  ];
  const open = event("v2/insert/1", "started");
  expect(unfinished(first)).toEqual([job]);
  // A second command proves the same end after everything is done.
  const all = [
    ...first,
    event("v2/check/0", "verified"),
    event("verified", "verified"),
  ];
  expect(unfinished(all)).toEqual([]);
  expect(unfinished([...all, first[1]!])).toEqual([]);
  expect(unfinished([closed])).toEqual([]);
  // Nothing was ever sent.
  const refused = event("v2/insert/0", "started", "refused");
  expect(unfinished([refused])).toEqual([job]);
  expect(unfinished([refused, { ...refused, phase: "failed" }])).toEqual([]);
  expect(unfinished([...first, closed])).toEqual([]);
  expect(unfinished([...first, open, closed])).toEqual([job]);
  expect(
    unfinished([...first, open, closed, { ...open, phase: "failed" }]),
  ).toEqual([]);
  // Two commands can prove the same end.
  const failed = { ...open, phase: "failed" } as const;
  expect(unfinished([...first, open, closed, failed, failed])).toEqual([]);
  // Only a rebuild can be closed. For a backfill this row makes no sense.
  expect(
    unfinished([
      { ...first[0]!, path: "copy/v2/insert/0" },
      { ...first[1]!, path: "copy/v2/insert/0" },
      { ...closed, path: "copy/closed" },
    ]),
  ).toEqual(["copy"]);
});

// Whoever adds late rows by hand needs the same settings as the copy.
it("the guide sets everything that the copy sets", () => {
  const guide = readFileSync(
    new URL("../../../docs/rebuilds.md", import.meta.url),
    "utf8",
  );
  const [, set] = /^SET\n([^;]*);/m.exec(guide)!;
  expect(
    Object.fromEntries(
      set!.split(",\n").map((line) => {
        const [name, value] = line.trim().split(" = ");
        return [name, value!.replace(/^'(.*)'$/, "$1")];
      }),
    ),
  ).toEqual({
    ...safeSettings,
    force_primary_key: "0",
    force_index_by_date: "0",
    session_timezone: "",
  });
});

it.effect("finds what an insert computes in a definition", () =>
  Effect.gen(function* () {
    const found = yield* computedOnInsert(
      `CREATE TABLE t (
        \`id\` UInt64, type String, v Array(Float32),
        INDEX a (lower(type), id) TYPE minmax GRANULARITY 1,
        INDEX b v TYPE vector_similarity('hnsw', 'L2Distance', 2) GRANULARITY 1,
        CONSTRAINT c CHECK (id > 0) OR (id = 0),
        CONSTRAINT d ASSUME id > 0,
        PROJECTION e (WITH id + 1 AS n SELECT n, type ORDER BY (type, n)),
        PROJECTION f (SELECT (id, 1).1, count() GROUP BY id),
        PROJECTION g INDEX lower(type) TYPE basic
      ) ENGINE = MergeTree PARTITION BY id % 7 PRIMARY KEY id ORDER BY (id, type) SAMPLE BY id SETTINGS index_granularity = 1 COMMENT 'ORDER BY x';`,
    );
    const sql = (parts: readonly { what: string; sql: string }[]) =>
      parts.map((p) => [p.what, p.sql]);
    expect(sql(found.expressions)).toEqual([
      ["INDEX a", "(lower(type), id)"],
      ["INDEX b", "v"],
      ["PROJECTION g", "lower(type)"],
      ["PARTITION BY", "id % 7"],
      ["PRIMARY KEY", "id"],
      ["ORDER BY", "(id, type)"],
      ["SAMPLE BY", "id"],
    ]);
    expect(sql(found.checks)).toEqual([
      ["CONSTRAINT c", "(id > 0) OR (id = 0)"],
    ]);
    expect(sql(found.projections)).toEqual([
      [
        "PROJECTION e",
        "WITH id + 1 AS n SELECT n, type, tuple((type, n)) FROM {rows}",
      ],
      ["PROJECTION f", "SELECT (id, 1).1, count() FROM {rows} GROUP BY id"],
    ]);
    expect(found.unknown).toEqual(["INDEX b"]);
    expect(found.partition).toBe("id % 7");
    expect([...found.types]).toEqual([
      ["id", "UInt64"],
      ["type", "String"],
      ["v", "Array"],
    ]);
  }),
);

it.effect("blames a filter only if the server says that there is one", () =>
  Effect.gen(function* () {
    const failed = (reason?: string) =>
      new DatabaseError({ operation: "query", reason, cause: new Error("x") });
    const ask = (alone: Effect.Effect<unknown[], DatabaseError>) =>
      unfiltered("j", Effect.fail(failed("UNKNOWN_IDENTIFIER"))).pipe(
        Effect.provideService(Database, {
          rows: () => alone,
          command: () => Effect.void,
          append: () => Effect.void,
        }),
        Effect.flip,
      );
    expect(yield* ask(Effect.succeed([{ filter: "" }]))).toMatchObject({
      reason: "UNKNOWN_IDENTIFIER",
    });
    const lost = failed();
    expect(yield* ask(Effect.fail(lost))).toBe(lost);
    for (const alone of [
      Effect.succeed([{ filter: "a" }]),
      Effect.succeed([]),
      Effect.fail(failed("UNKNOWN_IDENTIFIER")),
    ])
      expect(yield* ask(alone)).toMatchObject({
        reason: expect.stringMatching(/Set filter = ''/),
      });
  }),
);
