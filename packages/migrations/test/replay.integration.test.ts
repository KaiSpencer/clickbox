import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem, Tracer } from "effect";
import { join } from "node:path";
import { parseChanges as parse } from "../src/generate.ts";
import { openReplay, reconstruct } from "../src/schema.ts";

// Every embedded engine opens exactly one of these spans.
const sessions = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let count = 0;
    const tracer = Tracer.make({
      span(options) {
        if (options.name === "chDB.session") count++;
        return new Tracer.NativeSpan(options);
      },
    });
    // Close the engine too, as the end of an operation does.
    const result = yield* effect.pipe(Effect.scoped, Effect.withTracer(tracer));
    return { result, count };
  });

const parseChanges = (sql: readonly string[]) =>
  parse(sql.map((statement) => statement + ";"));

const statements = [
  "CREATE TABLE events (id UInt32, name String DEFAULT 'none', n UInt32) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE totals (id UInt32, c UInt64) ENGINE=MergeTree ORDER BY id",
  "CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS c FROM events GROUP BY id",
  "ALTER TABLE events ADD COLUMN label String AFTER id",
  "ALTER TABLE events MODIFY COLUMN n UInt64",
  "DROP VIEW counts",
  "RENAME TABLE totals TO archive",
  // Reuses a retired name.
  "CREATE TABLE totals (id UInt64) ENGINE=MergeTree ORDER BY id",
  "ALTER TABLE events DROP COLUMN name",
  "DROP TABLE archive",
];

it.live("a continued replay matches a fresh one after every statement", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges(statements);
    expect(steps).toHaveLength(statements.length);
    const prefixes = steps.map((_, i) => steps.slice(0, i + 1));
    const fresh = yield* Effect.forEach(prefixes, (prefix) =>
      reconstruct(prefix),
    );
    const { result, count } = yield* sessions(
      Effect.gen(function* () {
        const replay = yield* openReplay();
        return yield* Effect.forEach(prefixes, replay.at);
      }),
    );
    expect(result).toEqual(fresh);
    expect(count).toBe(1);
  }).pipe(Effect.provide(platform)),
);

const rejected = "check SQL and dependencies";
it.live.each<readonly [string, string]>([
  ["a UInt8 DEFAULT nope + 1", "UNKNOWN_IDENTIFIER nope"],
  ["a UInt8, INDEX i nope TYPE minmax", "UNKNOWN_IDENTIFIER nope"],
  ["a String CODEC(NOPE)", rejected + " (unknown codec NOPE)"],
  // ClickHouse quotes the value. It can look like another error.
  ["a UInt8 DEFAULT toUInt8('Unknown column SENTINEL')", rejected],
  ["a UInt8 DEFAULT toUInt8('Unknown setting ''SENTINEL''')", rejected],
  [
    "a UInt8 DEFAULT toUInt8('Code: 1. DB::Exception: Missing columns: SENTINEL')",
    rejected,
  ],
])("a failed replay of %s repeats names, not values", ([columns, detail]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      `CREATE TABLE t (id UInt32, ${columns}) ENGINE=MergeTree ORDER BY id`,
    ]);
    const { message } = yield* Effect.flip(reconstruct(steps));
    expect(message.split("Schema replay failed: ")[1]).toBe(detail);
  }).pipe(Effect.provide(platform)),
);

it.live("an empty history needs no engine, and an equal one no replay", () =>
  Effect.gen(function* () {
    const steps = (yield* parseChanges(statements)).slice(0, 2);
    const empty = yield* sessions(reconstruct([]));
    expect(empty).toEqual({ result: [], count: 0 });
    const { count } = yield* sessions(
      Effect.gen(function* () {
        const replay = yield* openReplay();
        const first = yield* replay.at(steps);
        expect(yield* replay.at([...steps])).toBe(first);
      }),
    );
    expect(count).toBe(1);
  }).pipe(Effect.provide(platform)),
);

it.live("a different or shorter history never reuses an engine", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges(statements);
    const other = yield* parseChanges([
      statements[0]!.replace("n UInt32", "n UInt16"),
      statements[1]!,
    ]);
    const histories = [
      steps.slice(0, 2),
      other,
      steps.slice(0, 4),
      steps.slice(0, 1),
    ];
    const fresh = yield* Effect.forEach(histories, (h) => reconstruct(h));
    const { result, count } = yield* sessions(
      Effect.gen(function* () {
        const replay = yield* openReplay();
        return yield* Effect.forEach(histories, replay.at);
      }),
    );
    expect(result).toEqual(fresh);
    expect(count).toBe(4);
  }).pipe(Effect.provide(platform)),
);

it.live("a failed statement does not poison the next replay", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges(statements);
    const base = steps.slice(0, 1);
    const expected = yield* reconstruct(base);
    const replay = yield* openReplay();
    yield* replay.at(base);
    // Valid to the parser, refused by the engine after an earlier success.
    const broken = [
      ...base,
      { ...steps[3]!, sql: "ALTER TABLE events ADD COLUMN extra String" },
      {
        ...steps[3]!,
        path: "broken.sql",
        sql: "ALTER TABLE events ADD COLUMN bad String AFTER missing",
      },
    ];
    expect(yield* Effect.flip(replay.at(broken))).toMatchObject({
      path: expect.any(String),
    });
    expect(yield* replay.at(base)).toEqual(expected);
  }).pipe(Effect.provide(platform)),
);

it.live("replays external contracts once and keeps them out of history", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const root = join(dir, "migrations");
    yield* fs.makeDirectory(join(dir, "external"));
    const contract = join(dir, "external", "upstream.sql");
    const define = (columns: string) =>
      fs.writeFileString(
        contract,
        `CREATE TABLE upstream (${columns}) ENGINE=MergeTree ORDER BY id;`,
      );
    yield* define("id UInt32");
    const steps = yield* parseChanges([
      "CREATE TABLE copies (id UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW copy TO copies AS SELECT id FROM upstream",
    ]);
    const { result, count } = yield* sessions(
      Effect.gen(function* () {
        const replay = yield* openReplay(root);
        const before = yield* replay.at(steps.slice(0, 1));
        // The operation keeps the contract it validated.
        yield* define("id UInt32, extra String");
        const after = yield* replay.at(steps);
        return { before, after, contracts: yield* replay.contracts };
      }),
    );
    expect(count).toBe(1);
    expect(result.before.map((t) => t.name)).toEqual(["copies"]);
    expect(result.after.map((t) => t.name)).toEqual(["copies", "copy"]);
    expect(result.contracts).toMatchObject([
      { name: "upstream", columns: [["id", "UInt32"]] },
    ]);
    // The next operation reads the changed contract.
    const next = yield* openReplay(root);
    expect(yield* next.contracts).toMatchObject([
      {
        columns: [
          ["id", "UInt32"],
          ["extra", "String"],
        ],
      },
    ]);
    const write = yield* parseChanges(["DROP TABLE upstream"]);
    expect(String(yield* Effect.flip(next.at(write)))).toContain(
      "Cannot write to an external table",
    );
  }).pipe(Effect.provide(platform)),
);

it.live("a cached snapshot keeps a shared engine correct", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const root = join(dir, "migrations");
    const steps = yield* parseChanges(statements);
    const [first, second, third] = [1, 4, 5].map((n) => steps.slice(0, n));
    const fresh = {
      second: yield* reconstruct(second!),
      third: yield* reconstruct(third!),
    };
    yield* reconstruct(second!, root);
    const { result, count } = yield* sessions(
      Effect.gen(function* () {
        const replay = yield* openReplay(root);
        // Replayed, then read from the cache, then replayed past both.
        yield* replay.at(first!);
        return {
          second: yield* replay.at(second!),
          third: yield* replay.at(third!),
        };
      }),
    );
    expect(result).toEqual(fresh);
    expect(count).toBe(1);
  }).pipe(Effect.provide(platform)),
);

it.live("a shared engine still executes seeds after a DDL replay", () =>
  Effect.gen(function* () {
    const steps = (yield* parseChanges(statements)).slice(0, 1);
    const seed = {
      kind: "insert" as const,
      literalSeed: true,
      path: "seed.sql",
      digest: "test",
      target: "events",
      sql: "INSERT INTO events (missing) VALUES (1)",
    };
    const replay = yield* openReplay();
    const expected = yield* replay.at(steps);
    expect(yield* replay.at([...steps, seed])).toEqual(expected);
    expect(
      yield* Effect.flip(replay.withSeeds([...steps, seed])),
    ).toMatchObject({ path: "seed.sql" });
    expect(yield* replay.at(steps)).toEqual(expected);
  }).pipe(Effect.provide(platform)),
);
