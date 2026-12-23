import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { classify } from "../src/model.ts";
import { generate, parseChanges as parse } from "../src/generate.ts";
import { checkOwnership, openReplay, reconstruct } from "../src/schema.ts";
import { validateReplay } from "../src/validate.ts";
import { AnalysisEngine } from "@clickbox/core";
import { localAnalysis } from "../src/local.ts";
import { uncertainQueries } from "../src/view-writes.ts";

const parseChanges = (sql: readonly string[]) =>
  parse(sql.map((statement) => statement + ";"));
const table = (name: string, columns: string, tail = "ORDER BY id") =>
  `CREATE TABLE ${name} (${columns}) ENGINE=MergeTree ${tail}`;
const old = table("events", "id UInt32, at DateTime, n UInt32 DEFAULT 1");
const swap = "EXCHANGE TABLES events AND events_new";
const totals = table("totals", "id UInt32, n UInt64");
const view =
  "CREATE MATERIALIZED VIEW mv TO totals AS SELECT id, n FROM events";
const checked = (statements: readonly string[]) =>
  Effect.gen(function* () {
    const replay = yield* openReplay();
    return yield* replay.checked(yield* parseChanges(statements));
  }).pipe(Effect.scoped);

it.live("swaps the definitions and leaves the views on the names", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      old,
      totals,
      view,
      table(
        "events_new",
        "id UInt32, at DateTime, n UInt32 DEFAULT 1",
        "PARTITION BY toYYYYMM(at) ORDER BY (at, id) SETTINGS index_granularity = 1024",
      ),
      swap,
      "ALTER TABLE events ADD COLUMN y UInt8",
      "ALTER TABLE events_new ADD COLUMN x UInt8",
      "RENAME TABLE events_new TO events_old",
      "DROP TABLE events_old",
    ]);
    expect(steps[4]).toMatchObject({
      kind: "exchangeTables",
      target: "events",
      to: "events_new",
    });
    expect(classify(steps[4]!, yield* validateReplay(steps))).toMatchObject({
      approval: true,
      compatibility: "breaking",
    });
    const at = (n: number) => reconstruct(steps.slice(0, n));
    const swapped = yield* at(5);
    const sql = (name: string) => swapped.find((t) => t.name === name)?.sql;
    expect(sql("events")).toContain("ORDER BY (at, id)");
    expect(sql("events")).toContain("index_granularity = 1024");
    expect(sql("events_new")).toContain("ORDER BY id");
    expect(sql("events_new")).not.toContain("1024");
    expect(sql("mv")).toContain("events");
    expect((yield* at(9)).map((t) => t.name)).toEqual([
      "events",
      "mv",
      "totals",
    ]);
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, readonly string[], string]>([
  ["an unknown table", [old, swap], "No table events_new exists"],
  [
    "the same table twice",
    [old, "EXCHANGE TABLES events AND events"],
    "Name two different tables.",
  ],
  [
    "a view",
    [old, totals, view, "EXCHANGE TABLES events AND mv"],
    "No table mv exists",
  ],
  [
    "a missing column that a view reads",
    [old, totals, view, table("events_new", "id UInt32, at DateTime"), swap],
    "View mv uses one of these tables",
  ],
  [
    "another type in a table that a view only looks in",
    [
      table("raw", "id UInt32, n UInt64"),
      table("ids", "id UInt32"),
      table("ids_new", "id UInt64"),
      totals,
      "CREATE MATERIALIZED VIEW mv TO totals AS SELECT id, n FROM raw WHERE id IN (SELECT id FROM ids)",
      "EXCHANGE TABLES ids AND ids_new",
    ],
    "View mv uses one of these tables",
  ],
  [
    "another column order in the table a view writes",
    [
      old,
      totals,
      view,
      table("totals_new", "n UInt64, id UInt32"),
      "EXCHANGE TABLES totals AND totals_new",
    ],
    "View mv uses one of these tables",
  ],
  [
    "a column that becomes MATERIALIZED",
    [
      old,
      totals,
      view,
      table("events_new", "id UInt32, at DateTime, n UInt32 MATERIALIZED 1"),
      swap,
    ],
    "View mv uses one of these tables",
  ],
  [
    "another type in a table that a view reads",
    [
      old,
      totals,
      view,
      table("events_new", "id UInt32, at DateTime, n Array(UInt32)"),
      swap,
    ],
    "View mv uses one of these tables",
  ],
  [
    "another constraint on the table a view writes",
    [
      old,
      totals,
      view,
      table("totals_new", "id UInt32, n UInt64, CONSTRAINT c CHECK n > 0"),
      "EXCHANGE TABLES totals AND totals_new",
    ],
    "the same constraints",
  ],
  [
    "a Memory table",
    [old, "CREATE TABLE events_new (id UInt32) ENGINE=Memory", swap],
    "events_new uses Memory",
  ],
  [
    "a table that a refresh replaces",
    [
      old,
      totals,
      "CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 DAY TO totals EMPTY AS SELECT id, n FROM events",
      table("spare", "id UInt32, n UInt64"),
      "EXCHANGE TABLES spare AND totals",
    ],
    "mv",
  ],
])("refuses %s", ([, statements, reason]) =>
  Effect.gen(function* () {
    expect(String(yield* Effect.flip(checked(statements)))).toContain(reason);
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string, string]>([
  ["type", "n UInt32", "n UInt8"],
  ["default", "n UInt32 DEFAULT 1", "n UInt32 DEFAULT 2"],
  [
    "large default",
    "n UInt64 DEFAULT 9007199254740992",
    "n UInt64 DEFAULT 9007199254740993",
  ],
  [
    "large default of another type",
    "n UInt64 DEFAULT cityHash64(9007199254740993)",
    "n UInt64 DEFAULT cityHash64('9007199254740993')",
  ],
  [
    "sign of a zero default",
    "n UInt64 DEFAULT reinterpretAsUInt64(0.)",
    "n UInt64 DEFAULT reinterpretAsUInt64(-0.)",
  ],
  [
    "default that is not a finite number",
    "n Float64 DEFAULT inf",
    "n Float64 DEFAULT nan",
  ],
  [
    "large hexadecimal default",
    "n UInt64 DEFAULT 0x20000000000000",
    "n UInt64 DEFAULT 0x20000000000001",
  ],
  [
    "default with a NUL",
    String.raw`n String DEFAULT 'a\0b'`,
    String.raw`n String DEFAULT 'a\0c'`,
  ],
  ["expression", "n UInt32 MATERIALIZED 1", "n UInt32 MATERIALIZED 2"],
])("a view does not get another %s without notice", ([, a, b]) =>
  Effect.gen(function* () {
    const tables = [
      table("events", "id UInt32, " + a),
      table("events_new", "id UInt32, " + b),
    ];
    // As the source of a view, then as its TO table.
    for (const statements of [
      [totals, view],
      [
        table("raw", "id UInt32"),
        "CREATE MATERIALIZED VIEW mv TO events AS SELECT id FROM raw",
      ],
    ])
      expect(
        String(yield* Effect.flip(checked([...tables, ...statements, swap]))),
      ).toContain("the same types and defaults");
    yield* checked([...tables, swap]);
  }).pipe(Effect.provide(platform)),
);

it.live.each([
  "SELECT id, n FROM events FINAL",
  "SELECT id, n FROM events WHERE _partition_id != ''",
  "SELECT id, n FROM events WHERE id IN (SELECT id FROM events FINAL)",
])("the storage matters to a view with %s", (query) =>
  Effect.gen(function* () {
    const replacing = (name: string, key: string) =>
      `CREATE TABLE ${name} (id UInt32, n UInt32) ENGINE=ReplacingMergeTree ORDER BY ${key}`;
    const history = (sql: string) => [
      replacing("events", "id"),
      replacing("events_new", "(n, id)"),
      totals,
      `CREATE MATERIALIZED VIEW mv REFRESH EVERY 1 DAY APPEND TO totals EMPTY AS ${sql}`,
      swap,
    ];
    expect(String(yield* Effect.flip(checked(history(query))))).toContain(
      "both tables need the same engine, keys",
    );
    yield* checked(history("SELECT id, n FROM events"));
  }).pipe(Effect.provide(platform)),
);

it.live("names the swap even if a later statement drops the view", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      checked([
        old,
        totals,
        view,
        table("events_new", "id UInt32"),
        swap,
        "DROP VIEW mv",
      ]),
    );
    expect(String(error)).toContain("Drop the view first");
    yield* checked([
      old,
      totals,
      view,
      table("events_new", "id UInt32"),
      "DROP VIEW mv",
      swap,
    ]);
  }).pipe(Effect.provide(platform)),
);

it.effect("checks a swap whose name later belongs to a view", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([swap, "DROP VIEW events"]);
    for (const external of [false, true])
      expect(uncertainQueries(steps, external)).toEqual([steps[0]]);
  }).pipe(Effect.provide(platform)),
);

// A project without schema/ replays its history this way in migrate check.
it.live.each([false, true])(
  "migrate check refuses a swap whose view is dropped later, external tables %s",
  (external) =>
    Effect.gen(function* () {
      const check = (statements: readonly string[]) =>
        Effect.flatMap(parseChanges(statements), (steps) =>
          Effect.void.pipe(
            Effect.andThen(AnalysisEngine),
            Effect.provide(localAnalysis(steps, undefined, true, external)),
          ),
        );
      const narrow = table("events_new", "id UInt32");
      const error = yield* Effect.flip(
        check([old, totals, view, narrow, swap, "DROP VIEW mv"]),
      );
      expect(String(error)).toContain("Drop the view first");
      yield* check([old, totals, view, narrow, "DROP VIEW mv", swap]);
    }).pipe(Effect.provide(platform)),
);

it.effect.each(["events", "events_new"])(
  "refuses a swap of the external table %s",
  (name) =>
    Effect.gen(function* () {
      const external = yield* parseChanges([table(name, "id UInt32")]);
      const steps = yield* parseChanges([swap]);
      expect(
        String(yield* Effect.flip(checkOwnership(external, steps))),
      ).toContain("Cannot write to an external table");
    }).pipe(Effect.provide(platform)),
);

it.effect.each([
  "EXCHANGE TABLES a AND b, c AND d",
  "EXCHANGE TABLES db.a AND b",
  "EXCHANGE TABLES IF EXISTS a AND b",
])("refuses %s", (sql) =>
  Effect.gen(function* () {
    expect(String(yield* Effect.flip(parseChanges([sql])))).toContain(
      "EXCHANGE TABLES supports two unqualified tables without options",
    );
  }).pipe(Effect.provide(platform)),
);

it.live("does not generate a revert of a swap", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const root = join(dir, "migrations");
    const write = (name: string, sql: readonly string[]) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(join(root, name), { recursive: true });
        yield* fs.writeFileString(
          join(root, name, "migration.sql"),
          sql.join(";\n") + ";\n",
        );
      });
    yield* fs.makeDirectory(root);
    yield* fs.writeFileString(
      join(root, ".clickbox.json"),
      JSON.stringify({ version: 1, project: crypto.randomUUID() }),
    );
    yield* write("20260101000000_tables", [
      old,
      old.replace("events", "events_new"),
    ]);
    yield* write("20260102000000_swap", [swap]);
    expect(
      String(
        yield* Effect.flip(generate(root, "20260102000000_swap", {}, true)),
      ),
    ).toContain("Cannot revert EXCHANGE TABLES automatically");
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("a large number outside the columns does not count as a default", () =>
  checked([
    table("events", "id UInt64, n UInt64 DEFAULT 9007199254740993"),
    table(
      "events_new",
      "id UInt64, n UInt64 DEFAULT 9007199254740993",
      "ORDER BY cityHash64(id, 1234567890123456)",
    ),
    totals,
    "CREATE MATERIALIZED VIEW mv TO totals AS SELECT toUInt32(id) AS id, n FROM events",
    swap,
  ]).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string, string]>([
  [
    "defaults",
    String.raw`v String DEFAULT '\xFF'`,
    String.raw`v String DEFAULT '\xFE'`,
  ],
  ["enums", String.raw`v Enum8('\xFF' = 1)`, String.raw`v Enum8('\xFE' = 1)`],
])("a view stops the swap of %s that differ only in such a byte", ([, a, b]) =>
  Effect.gen(function* () {
    const pair = (other: string) => [
      table("events", "id UInt32, " + a),
      table("events_new", "id UInt32, " + other),
    ];
    const tables = pair(b);
    const raw = table("raw", "id UInt32");
    const mv = "CREATE MATERIALIZED VIEW mv TO events AS SELECT id FROM raw";
    expect(
      String(yield* Effect.flip(checked([...tables, raw, mv, swap]))),
    ).toContain("both need the same columns");
    yield* checked([...tables, swap]);
    yield* checked([...pair(a), raw, mv, swap]);
  }).pipe(Effect.provide(platform)),
);
