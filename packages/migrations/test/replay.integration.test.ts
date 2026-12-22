import { expect, it } from "@effect/vitest";
import { platform } from "@clickbox/core/platform";
import { Effect, FileSystem, Tracer } from "effect";
import { join } from "node:path";
import { parseChanges as parse } from "../src/generate.ts";
import { align, differences, openReplay, reconstruct } from "../src/schema.ts";
import { AnalysisEngine } from "@clickbox/core";
import { localAnalysis } from "../src/local.ts";
import { validateDeployment } from "../src/validate.ts";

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
        return yield* Effect.forEach(prefixes, (prefix) => replay.at(prefix));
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

it.live.each<readonly [string, string]>([
  [
    "merge_with_ttl_timeout = 60, ttl_only_drop_parts = 2",
    rejected + " (invalid value of setting ttl_only_drop_parts)",
  ],
  [
    "merge_selector_algorithm = 'zz'",
    rejected + " (invalid value of setting merge_selector_algorithm)",
  ],
  // The value is not a name.
  [
    "merge_with_ttl_timeout = ': while setting ''SENTINEL'' to value '",
    rejected + " (invalid value of setting merge_with_ttl_timeout)",
  ],
  ["`foo-bar` = 1", rejected + " (unknown setting foo-bar)"],
])("a failed replay of %s names the setting", ([setting, detail]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id",
      "ALTER TABLE t MODIFY SETTING " + setting,
    ]);
    const { message } = yield* Effect.flip(reconstruct(steps));
    expect(message.split("Schema replay failed: ")[1]).toBe(detail);
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, boolean]>([
  ["MODIFY COLUMN gone CODEC(LZ4)", true],
  ["MODIFY COLUMN gone REMOVE COMMENT", true],
  ["COMMENT COLUMN gone 'x'", false],
  ["COMMENT COLUMN gone ''", false],
])("replays %s on an is_deleted column", ([change, refused]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE t (id UInt32, v UInt32, gone UInt8 COMMENT 'c') ENGINE=ReplacingMergeTree(v, gone) ORDER BY id",
      "ALTER TABLE t " + change,
    ]);
    const result = yield* Effect.result(reconstruct(steps));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(
      refused
        ? expect.stringContaining(
            "(gone is the sign or is_deleted column of the engine.",
          )
        : undefined,
    );
  }).pipe(Effect.provide(platform)),
);

it.live.each([
  "CREATE MATERIALIZED VIEW w TO t AS ",
  "ALTER TABLE E MODIFY QUERY ",
])("refuses a column that the TO table does not have in %s", (start) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE s (id UInt32, n UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE t (id UInt32, c UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW E TO t AS SELECT id FROM s",
      start + "SELECT id, n AS nope FROM s",
    ]);
    expect(
      String(
        yield* Effect.flip(reconstruct(steps, undefined, undefined, steps)),
      ),
    ).toContain(
      "#00000004: Schema replay failed: check SQL and dependencies (the TO table has no column nope, which the view returns)",
    );
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, readonly string[], string]>([
  [
    "a column that the TO table does not have",
    ["ALTER TABLE a MODIFY QUERY SELECT id, id AS typo FROM s"],
    "the TO table has no column typo",
  ],
  [
    "a cycle that a later statement ends",
    [
      "ALTER TABLE a MODIFY QUERY SELECT id FROM y",
      "ALTER TABLE b MODIFY QUERY SELECT id FROM s",
    ],
    "View a writes to x, which cannot take new rows",
  ],
  [
    "a type that a later statement corrects",
    [
      "ALTER TABLE a MODIFY QUERY SELECT [id] AS id FROM s",
      "ALTER TABLE a MODIFY QUERY SELECT id FROM s",
    ],
    "View a returns id as Array(UInt32)",
  ],
])("both replays refuse %s", ([, changes, reason]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      ...["s", "x", "y"].map(
        (t) => `CREATE TABLE ${t} (id UInt32) ENGINE=MergeTree ORDER BY id`,
      ),
      "CREATE MATERIALIZED VIEW a TO x AS SELECT id FROM s",
      "CREATE MATERIALIZED VIEW b TO y AS SELECT id FROM x",
      ...changes,
    ]);
    const replayed = reconstruct(steps, undefined, undefined, steps);
    expect(String(yield* Effect.flip(replayed))).toContain(reason);
    expect(
      String(
        yield* Effect.flip(
          AnalysisEngine.pipe(
            Effect.provide(localAnalysis(steps, undefined, true)),
          ),
        ),
      ),
    ).toContain(reason);
  }).pipe(Effect.provide(platform)),
);

const chained = (name: string, after = "") =>
  `CREATE MATERIALIZED VIEW ${name} REFRESH EVERY 1 SECOND ${after && `DEPENDS ON ${after} `}APPEND TO x AS SELECT id FROM s`;
it.live.each<readonly [string, readonly string[], string | undefined]>([
  ["views in any order", [chained("a", "b"), chained("b")], undefined],
  [
    "a missing view",
    [chained("a", "gone")],
    "View a would never refresh, because it depends on gone.",
  ],
  [
    "a table",
    [chained("a", "s")],
    "View a would never refresh, because it depends on s.",
  ],
  [
    "a view that goes away",
    [chained("a", "b"), chained("b"), "DROP VIEW b"],
    "View a would never refresh, because it depends on b.",
  ],
  [
    "a view that both let go",
    [
      chained("a", "b"),
      chained("b"),
      "DROP VIEW b",
      "ALTER TABLE a MODIFY REFRESH EVERY 1 DAY APPEND",
    ],
    undefined,
  ],
  [
    "a loop",
    [chained("a", "b"), chained("b", "c"), chained("c", "a")],
    "DEPENDS ON leads back to it.",
  ],
  [
    "a type that the TO table cannot take",
    [chained("a").replace("SELECT id", "SELECT [id] AS id")],
    "in x. Every refresh would fail.",
  ],
  [
    "a new query with a column that the TO table does not have",
    [chained("a"), "ALTER TABLE a MODIFY QUERY SELECT id, 1 AS typo FROM s"],
    "the TO table has no column typo",
  ],
])("both replays check the schedule of %s", ([, changes, reason]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      ...["s", "x"].map(
        (t) => `CREATE TABLE ${t} (id UInt32) ENGINE=MergeTree ORDER BY id`,
      ),
      ...changes,
    ]);
    const checks = [
      Effect.flatMap(openReplay(), (r) => r.checked(steps)).pipe(
        Effect.scoped,
        Effect.exit,
      ),
      AnalysisEngine.pipe(
        Effect.provide(localAnalysis(steps, undefined, true)),
        Effect.exit,
      ),
    ];
    for (const check of checks) {
      const exit = yield* check;
      const failure = exit._tag === "Failure" ? String(exit.cause) : undefined;
      expect(failure).toEqual(reason && expect.stringContaining(reason));
    }
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string, boolean]>([
  ["DEFINER = deployer SQL SECURITY DEFINER ", "", true],
  [
    "DEFINER = a SQL SECURITY DEFINER ",
    "DEFINER = a SQL SECURITY DEFINER ",
    true,
  ],
  [
    "DEFINER = b SQL SECURITY DEFINER ",
    "DEFINER = a SQL SECURITY DEFINER ",
    false,
  ],
  // ClickHouse shows quotes only where a name needs them.
  [
    "DEFINER = a SQL SECURITY DEFINER ",
    "DEFINER = `a` SQL SECURITY DEFINER ",
    true,
  ],
  [
    "DEFINER = `table` SQL SECURITY DEFINER ",
    "DEFINER = `table` SQL SECURITY DEFINER ",
    true,
  ],
  [
    "DEFINER = `a-b` SQL SECURITY DEFINER ",
    "DEFINER = `a-b` SQL SECURITY DEFINER ",
    true,
  ],
  [
    "DEFINER = `a-c` SQL SECURITY DEFINER ",
    "DEFINER = `a-b` SQL SECURITY DEFINER ",
    false,
  ],
  ["SQL SECURITY NONE ", "DEFINER = none SQL SECURITY DEFINER ", false],
  // ClickHouse accepts and shows a user with NONE, which makes no difference.
  ["DEFINER = a SQL SECURITY NONE ", "DEFINER = a SQL SECURITY NONE ", true],
  ["DEFINER = a SQL SECURITY NONE ", "SQL SECURITY NONE ", true],
  ["DEFINER = a SQL SECURITY NONE ", "", false],
  // Both leave it to the session.
  [
    "DEFINER = deployer SQL SECURITY DEFINER ",
    "DEFINER = CURRENT_USER SQL SECURITY DEFINER ",
    true,
  ],
  ["SQL SECURITY NONE ", "", false],
  ["DEFINER = deployer SQL SECURITY DEFINER ", "SQL SECURITY NONE ", false],
])("compares a live view with %s and a declared %s", ([live, declared, same]) =>
  Effect.gen(function* () {
    const sql = (security: string) =>
      `CREATE MATERIALIZED VIEW a REFRESH EVERY 1 DAY APPEND TO x (\`id\` UInt32) ${security}AS SELECT id FROM s;`;
    const steps = yield* parseChanges([
      sql(declared).replace("AS SELECT", "EMPTY AS SELECT").slice(0, -1),
    ]);
    const table = { name: "a", engine: "MaterializedView", columns: [] };
    const expected = [
      {
        ...table,
        sql: sql(
          /CURRENT_USER/.test(declared)
            ? ""
            : declared
                .replace(/`(\w+)`/, "$1")
                .replace(/.*(?=SQL SECURITY NONE)/, ""),
        ),
      },
    ];
    const actual = yield* align(
      expected,
      [{ ...table, sql: sql(live) }],
      steps,
    );
    expect(differences(expected, actual)).toHaveLength(same ? 0 : 1);
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string, string]>([
  [
    "TO x DEFINER = other SQL SECURITY DEFINER",
    "TO x",
    "DEFINER = other SQL SECURITY DEFINER ",
  ],
  ["TO x SQL SECURITY NONE", "TO x", "SQL SECURITY NONE "],
  [
    "TO x DEFINER = `other` SQL SECURITY DEFINER",
    "TO x",
    "DEFINER = other SQL SECURITY DEFINER ",
  ],
  [
    "TO x (id UInt32,) DEFINER = other SQL SECURITY DEFINER",
    "TO x",
    "DEFINER = other SQL SECURITY DEFINER ",
  ],
  [
    "TO x DEFINER = `current_user` SQL SECURITY DEFINER",
    "TO x",
    "DEFINER = `current_user` SQL SECURITY DEFINER ",
  ],
  [
    'TO x DEFINER = "current_user" SQL SECURITY DEFINER',
    "TO x",
    "DEFINER = `current_user` SQL SECURITY DEFINER ",
  ],
  [
    'REFRESH EVERY 1 DAY APPEND TO x DEFINER = "a-b" SQL SECURITY DEFINER EMPTY',
    "REFRESH EVERY 1 DAY APPEND TO x",
    "DEFINER = `a-b` SQL SECURITY DEFINER ",
  ],
  [
    "REFRESH EVERY 1 DAY APPEND TO x DEFINER other SQL SECURITY DEFINER EMPTY",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "DEFINER = other SQL SECURITY DEFINER ",
  ],
  [
    "REFRESH EVERY 1 DAY APPEND TO x DEFINER as EMPTY",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "DEFINER = as SQL SECURITY DEFINER ",
  ],
  [
    "REFRESH EVERY 1 DAY APPEND TO x DEFINER definer SQL SECURITY DEFINER",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "DEFINER = definer SQL SECURITY DEFINER ",
  ],
  // This is a user, not the type.
  [
    "REFRESH EVERY 1 DAY APPEND TO x DEFINER = none SQL SECURITY DEFINER EMPTY",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "DEFINER = none SQL SECURITY DEFINER ",
  ],
  [
    "REFRESH EVERY 1 DAY APPEND TO x SQL SECURITY DEFINER DEFINER = as EMPTY",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "DEFINER = as SQL SECURITY DEFINER ",
  ],
  [
    "REFRESH EVERY 1 DAY APPEND TO x SQL SECURITY NONE",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "SQL SECURITY NONE ",
  ],
  [
    "REFRESH EVERY 1 DAY APPEND TO x DEFINER = CURRENT_USER SQL SECURITY DEFINER",
    "REFRESH EVERY 1 DAY APPEND TO x",
    "",
  ],
])(
  "both replays accept a user they do not have in %s",
  ([written, head, clause]) =>
    Effect.gen(function* () {
      const steps = yield* parseChanges([
        ...["s", "x"].map(
          (t) => `CREATE TABLE ${t} (id UInt32) ENGINE=MergeTree ORDER BY id`,
        ),
        `CREATE MATERIALIZED VIEW to ${written} AS SELECT id FROM s`,
      ]);
      yield* AnalysisEngine.pipe(
        Effect.provide(localAnalysis(steps, undefined, true)),
      );
      const view = (yield* reconstruct(steps)).find((t) => t.name === "to");
      expect(view!.sql).toBe(
        `CREATE MATERIALIZED VIEW to ${head} (\`id\` UInt32) ${clause}AS SELECT id FROM s;`,
      );
    }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string]>([
  ["DEFINER = a SQL SECURITY INVOKER", "SQL SECURITY INVOKER"],
  ["SQL SECURITY INVOKER", "SQL SECURITY INVOKER"],
  ["DEFINER = 'a' SQL SECURITY DEFINER", "quoted DEFINER"],
  ["DEFINER = 'a@h' SQL SECURITY DEFINER", "DEFINER with a host"],
  ["DEFINER = a@h SQL SECURITY DEFINER", ""],
  ["DEFINER = 'a@h' SQL SECURITY NONE", ""],
  ["DEFINER = a DEFINER = 'b@h'", ""],
])("the offline check refuses %s", ([clause, reason]) =>
  Effect.gen(function* () {
    for (const head of ["TO x", "REFRESH EVERY 1 DAY APPEND TO x"]) {
      const exit = yield* parseChanges([
        ...["s", "x"].map(
          (t) => `CREATE TABLE ${t} (id UInt32) ENGINE=MergeTree ORDER BY id`,
        ),
        `CREATE MATERIALIZED VIEW v ${head} ${clause} AS SELECT id FROM s`,
      ]).pipe(
        Effect.flatMap((steps) =>
          AnalysisEngine.pipe(
            Effect.provide(localAnalysis(steps, undefined, true)),
          ),
        ),
        Effect.exit,
      );
      expect(exit._tag === "Failure" ? String(exit.cause) : "accepted").toMatch(
        new RegExp("InvalidMigration.*" + reason, "s"),
      );
    }
  }).pipe(Effect.provide(platform)),
);

// Migrations that earlier versions applied must still pass.
it.live.each<readonly [string, boolean]>([
  ["(id UInt32,) DEFINER = default SQL SECURITY DEFINER", true],
  ["(id UInt32,)", true],
  ["(id) DEFINER = default SQL SECURITY DEFINER", false],
  ['DEFINER = "a\\x2db" SQL SECURITY DEFINER', false],
  ['DEFINER = "a""b" SQL SECURITY DEFINER', false],
])(
  "validation takes %s with a schedule only if it can read it",
  ([clauses, reads]) =>
    Effect.gen(function* () {
      const check = (refresh: string) =>
        parseChanges([
          ...["s", "x"].map(
            (t) => `CREATE TABLE ${t} (id UInt32) ENGINE=MergeTree ORDER BY id`,
          ),
          `CREATE MATERIALIZED VIEW v ${refresh}TO x ${clauses} AS SELECT id FROM s`,
        ]).pipe(Effect.flatMap(validateDeployment), Effect.exit);
      expect((yield* check(""))._tag).toBe("Success");
      const scheduled = yield* check("REFRESH EVERY 1 DAY APPEND ");
      if (reads) expect(scheduled._tag).toBe("Success");
      else expect(String(scheduled)).toContain("Cannot read the clauses");
    }).pipe(Effect.provide(platform)),
);

it.live("a table can take the name of a view that refreshed", () =>
  Effect.gen(function* () {
    const [table] = yield* reconstruct(
      yield* parseChanges([
        "CREATE TABLE s (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE x (id UInt32) ENGINE=MergeTree ORDER BY id",
        chained("a"),
        "DROP VIEW a",
        "CREATE TABLE a (id UInt32) ENGINE=MergeTree ORDER BY id",
      ]),
    );
    expect(table!.sql).not.toContain("auto_statistics_types");
  }).pipe(Effect.provide(platform)),
);

it.live("a replay runs no view on its schedule", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE s (id UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE x (id UInt32) ENGINE=MergeTree ORDER BY id",
      "INSERT INTO s VALUES (1)",
      chained("a"),
      "ALTER TABLE a MODIFY REFRESH EVERY 1 SECOND SETTINGS refresh_retries = 0 APPEND",
      // Later statements can take long.
      "CREATE TABLE z (n UInt64) ENGINE=MergeTree ORDER BY n",
      "ALTER TABLE z ADD COLUMN m UInt64",
    ]);
    yield* Effect.gen(function* () {
      const engine = yield* AnalysisEngine;
      yield* Effect.sleep("2500 millis");
      expect(yield* engine.rows("SELECT count() AS n FROM x", {})).toEqual([
        { n: 0 },
      ]);
    }).pipe(Effect.provide(localAnalysis(steps)));
    const [view] = yield* reconstruct(steps);
    // Neither the user of the replay nor EMPTY is a part of the definition.
    expect(view!.sql).toBe(
      "CREATE MATERIALIZED VIEW a REFRESH EVERY 1 SECOND SETTINGS refresh_retries = 0 APPEND TO x (`id` UInt32) AS SELECT id FROM s;",
    );
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string, string]>([
  ["x Array(UInt32)", "x AS id", "View v returns id as Array(UInt32)"],
  ["x UInt32", "*", "the TO table has no column x"],
])(
  "an applied query may fail after an external table got %s",
  ([column, query, reason]) =>
    Effect.gen(function* () {
      // As if the column was different when the first change was applied.
      const steps = yield* parseChanges([
        `CREATE TABLE s (id UInt32, ${column}) ENGINE=MergeTree ORDER BY id`,
        "CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW v TO t AS SELECT id FROM s",
        `ALTER TABLE v MODIFY QUERY SELECT ${query} FROM s`,
        "ALTER TABLE v MODIFY QUERY SELECT id FROM s",
      ]);
      const replay = yield* openReplay();
      yield* replay.checked(steps.slice(0, 4), []);
      const [, , view] = yield* replay.checked(steps, steps.slice(4));
      expect(view!.sql).toContain("SELECT id FROM s");
      expect(
        String(yield* Effect.flip(replay.checked(steps, steps.slice(3)))),
      ).toContain(reason);
      // Offline, only the query that the view has now matters.
      const local = (list: typeof steps) =>
        AnalysisEngine.pipe(
          Effect.provide(localAnalysis(list, undefined, true, new Set(["s"]))),
        );
      yield* local(steps);
      expect(String(yield* Effect.flip(local(steps.slice(0, 4))))).toContain(
        reason,
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("a new query is checked for a view with any name", () =>
  Effect.gen(function* () {
    const tables = yield* reconstruct(
      yield* parseChanges([
        "CREATE TABLE s (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW E TO t AS SELECT id FROM s",
        "CREATE TABLE _clickbox_view (id UInt32) ENGINE=MergeTree ORDER BY id",
        "ALTER TABLE E MODIFY QUERY SELECT id FROM s WHERE id > 1",
      ]),
    );
    expect(tables.map((t) => t.name)).toEqual([
      "E",
      "_clickbox_view",
      "s",
      "t",
    ]);
    expect(tables[0]!.sql).toContain("WHERE id > 1");
  }).pipe(Effect.provide(platform)),
);

it.live("a failed replay names both limits of a Memory table", () =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE t (id UInt32) ENGINE=Memory",
      "ALTER TABLE t MODIFY SETTING min_rows_to_keep = 10, max_rows_to_keep = 2",
    ]);
    expect(String(yield* Effect.flip(reconstruct(steps)))).toContain(
      "(min_rows_to_keep cannot be higher than the max_rows_to_keep)",
    );
  }).pipe(Effect.provide(platform)),
);

it.live.each<readonly [string, string]>([
  ["n CODEC(NOPE)", "unknown codec NOPE"],
  ["f CODEC(ALP)", "codec ALP is not enabled by default"],
  ["s CODEC(Delta, LZ4)", "codec Delta does not support the type"],
  ["f CODEC(T64, LZ4)", "codec T64 does not support the type"],
  ["n CODEC(Delta)", "codec Delta needs another one after it, such as LZ4"],
  ["n CODEC(ZSTD(99))", "invalid parameters of codec ZSTD"],
  ["n CODEC(Delta(3), LZ4)", "invalid parameters of codec delta"],
  ["n CODEC(DoubleDelta(9))", "invalid parameters of codec DoubleDelta"],
  ["n CODEC(LZ4(3))", "invalid parameters of codec LZ4"],
  ["n CODEC(T64('x'), LZ4)", "invalid parameters of codec T64"],
  ["n CODEC(FPC, LZ4)", "codec FPC does not support the type"],
  ["n CODEC(ZSTD(3), LZ4)", "codecs ZSTD(3), LZ4 cannot be combined"],
  [
    "n CODEC(T64('bit'), ZSTD(3), LZ4)",
    "codecs T64('bit'), ZSTD(3), LZ4 cannot be combined",
  ],
  ["n CODEC(ZSTD('x'))", "a parameter or value has the wrong type: String,"],
  ["n CODEC(ZSTD(0.5))", "a parameter or value has the wrong type: "],
])("a failed replay of %s names the codec", ([change, detail]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([
      "CREATE TABLE t (n UInt32, s String, f Float64) ENGINE=MergeTree ORDER BY n",
      "ALTER TABLE t MODIFY COLUMN " + change,
    ]);
    expect(String(yield* Effect.flip(reconstruct(steps)))).toContain(
      "(" + detail,
    );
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
        return yield* Effect.forEach(histories, (prefix) => replay.at(prefix));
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
      yield* Effect.flip(replay.checked([...steps, seed], [seed])),
    ).toMatchObject({ path: "seed.sql" });
    expect(yield* replay.at(steps)).toEqual(expected);
  }).pipe(Effect.provide(platform)),
);

const written = [
  "CREATE TABLE s (id UInt32, n Nullable(UInt32), arr Array(UInt32), e UInt32 EPHEMERAL) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE d (id UInt32, `odd ``name` String) ENGINE=MergeTree ORDER BY id",
];
const view = (query: string) => "CREATE MATERIALIZED VIEW v TO d AS " + query;
it.live.each<readonly [string, string | undefined]>([
  ["SELECT groupArray(id) AS id FROM s", "id as Array(UInt32)"],
  ["SELECT arr AS id FROM s", "id as Array(UInt32)"],
  ["SELECT (id, 1) AS id FROM s", "id as Tuple(UInt32, UInt8)"],
  ["SELECT map(id, 1) AS id FROM s", "id as Map(UInt32, UInt8)"],
  ["SELECT sumState(id) AS id FROM s", "id as AggregateFunction(sum, UInt32)"],
  ["SELECT id, id AS `odd ``name` FROM s", undefined],
  ["SELECT toString(id) AS id FROM s", undefined],
  ["SELECT n AS id FROM s", undefined],
  [
    "WITH w AS (SELECT id FROM s) SELECT id + 0.5 AS id FROM w WHERE id > (SELECT max(id) FROM s)",
    undefined,
  ],
])("a view must be able to write what %s returns", ([query, refused]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([...written, view(query)]);
    const replay = yield* openReplay();
    const result = yield* Effect.result(replay.checked(steps));
    expect(
      result._tag === "Failure" ? String(result.failure) : undefined,
    ).toEqual(
      refused &&
        expect.stringContaining(
          `View v returns ${refused}, which ClickHouse cannot convert to UInt32 in d.`,
        ),
    );
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live.each<readonly [string, string]>([
  ["SELECT arr AS id FROM s", "View v returns id"],
  ["SELECT e AS id FROM s", "A view cannot read s.e"],
  ["SELECT id FROM s WHERE _part != ''", "A view cannot use _part"],
])("%s does not block its own removal", ([query, reason]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = join(yield* fs.makeTempDirectoryScoped(), "migrations");
    const all = yield* parseChanges([...written, view(query), "DROP VIEW v"]);
    const history = all.slice(0, -1);
    const replay = yield* openReplay(root);
    // Generation reads the history first, and caches it.
    yield* replay.at(history);
    // Only the pending views count when a migration is applied.
    yield* replay.checked(history, history.slice(0, 2));
    expect(yield* Effect.flip(replay.checked(history))).toMatchObject({
      reason: expect.stringContaining(reason),
    });
    yield* replay.checked(all);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("a seed cannot run through a broken view that is dropped later", () =>
  Effect.gen(function* () {
    const all = yield* parseChanges([
      ...written,
      view("SELECT arr AS id FROM s"),
      "INSERT INTO s (id) VALUES (1)",
      "DROP VIEW v",
    ]);
    const replay = yield* openReplay();
    expect(yield* Effect.flip(replay.checked(all, all.slice(2)))).toMatchObject(
      { path: all[3]!.path },
    );
    // The seed was applied before.
    yield* replay.checked(all, all.slice(4));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("a view may return columns that its destination lacks", () =>
  Effect.gen(function* () {
    const replay = yield* openReplay();
    yield* replay.checked(
      yield* parseChanges([
        "CREATE TABLE a (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE TABLE b (id UInt32) ENGINE=MergeTree ORDER BY id",
        "CREATE MATERIALIZED VIEW v TO b AS SELECT * FROM a",
        "ALTER TABLE a ADD COLUMN extra UInt32",
      ]),
    );
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live.each<readonly [string, readonly string[], string]>([
  [
    "a view whose query cannot run",
    [
      "CREATE MATERIALIZED VIEW wrong TO d AS SELECT id FROM s WHERE id IN (SELECT id FROM (SELECT id FROM s) AS a PREWHERE id = 1)",
    ],
    "ClickHouse cannot run the query of view wrong: check SQL and dependencies (ILLEGAL_PREWHERE).",
  ],
  [
    "a column that only an EPHEMERAL destination column takes",
    [
      "CREATE TABLE e (id UInt32 EPHEMERAL, x UInt32 DEFAULT id) ENGINE=MergeTree ORDER BY x",
      "CREATE MATERIALIZED VIEW wrong TO e AS SELECT [id] AS id FROM s",
    ],
    "View wrong returns id as Array(UInt32), which ClickHouse cannot convert to UInt32 in e.",
  ],
  [
    "a later view in a chain",
    [
      "CREATE MATERIALIZED VIEW first TO d AS SELECT id FROM s",
      "CREATE TABLE e (id UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE MATERIALIZED VIEW second TO e AS SELECT groupArray(id) AS id FROM d",
    ],
    "View second returns id as Array(UInt32)",
  ],
  [
    "a view that writes into its own source",
    ["CREATE MATERIALIZED VIEW loop TO s AS SELECT id FROM s"],
    "View loop writes to s, which cannot take new rows.",
  ],
])("names %s", ([, statements, reason]) =>
  Effect.gen(function* () {
    const steps = yield* parseChanges([...written, ...statements]);
    const replay = yield* openReplay();
    expect(yield* Effect.flip(replay.checked(steps))).toMatchObject({
      reason: expect.stringContaining(reason),
    });
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("a new seed can need the rows of an applied one", () =>
  Effect.gen(function* () {
    const all = yield* parseChanges([
      "CREATE TABLE raw (id UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE lookup (id UInt32, divisor UInt32) ENGINE=MergeTree ORDER BY id",
      "CREATE TABLE out (id UInt32) ENGINE=MergeTree ORDER BY id",
      "INSERT INTO lookup VALUES (1, 2)",
      "CREATE MATERIALIZED VIEW mv TO out AS SELECT intDiv(raw.id, lookup.divisor) AS id FROM raw LEFT JOIN lookup USING (id)",
      "INSERT INTO raw VALUES (1)",
      "INSERT INTO raw VALUES (5)",
    ]);
    const replay = yield* openReplay();
    yield* replay.checked(all.slice(0, 6), all.slice(5, 6));
    // No lookup row matches 5, so this one divides by zero.
    expect(yield* Effect.flip(replay.checked(all, all.slice(6)))).toMatchObject(
      { path: all[6]!.path },
    );
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("a new seed can fail because of the rows of an applied one", () =>
  Effect.gen(function* () {
    const all = yield* parseChanges([
      "CREATE TABLE s (id UInt32) ENGINE=Memory",
      "CREATE TABLE l (id UInt32, val String) ENGINE=Memory",
      "CREATE TABLE d (id UInt32) ENGINE=Memory",
      "INSERT INTO l VALUES (1, 'bad')",
      "CREATE MATERIALIZED VIEW v TO d AS SELECT toUInt32(l.val) AS id FROM s INNER JOIN l ON s.id = l.id",
      "INSERT INTO s VALUES (1)",
      "DROP VIEW v",
      "INSERT INTO s VALUES (1)",
    ]);
    const replay = yield* openReplay();
    expect(
      yield* Effect.flip(replay.checked(all.slice(0, 6), all.slice(5, 6))),
    ).toMatchObject({ path: all[5]!.path });
    // The first insert into s has failed on the server. A migration that drops
    // the view and inserts again still applies.
    yield* replay.checked(all, all.slice(6));
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
