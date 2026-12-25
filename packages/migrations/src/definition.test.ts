import { Effect } from "effect";
import { expect, it } from "@effect/vitest";
import type { DatabaseShape } from "@clickbox/core";
import {
  align,
  alignLive,
  outdatedColumns,
  replayed,
  type Snapshot,
} from "./catalog.ts";
import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import {
  emptyView,
  keepSettings,
  misreadView,
  namesStateVersion,
  sameDefinition,
  sameType,
  securityOf,
  settingNames,
  storageSettings,
  storedParts,
  viewParts,
  withSecurity,
  withGlobalWith,
  withoutInjected,
  withStorage,
} from "./definition.ts";
import type { MigrationSteps } from "./source.ts";

const table = (tail: string, columns = "`id` UInt32") =>
  `CREATE TABLE t (${columns}) ENGINE = MergeTree ORDER BY id${tail};`;
const fed = (rest: string, select = "a, b") =>
  `CREATE MATERIALIZED VIEW v TO t ${rest} AS SELECT ${select} FROM s;`;
const injected =
  "auto_statistics_types = '', default_compression_codec = 'LZ4'";
const inferred = { replayed: "first", versions: "inferred" } as const;
const state = (args: string) => `\`u\` AggregateFunction(${args})`;

it.effect.each([
  [
    "settings in another order",
    table(" SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1"),
    table(" SETTINGS ttl_only_drop_parts = 1, index_granularity = 8192"),
    true,
  ],
  [
    "a setting only one side has",
    table(" SETTINGS index_granularity = 8192"),
    table(" SETTINGS index_granularity = 8192, auto_statistics_types = ''"),
    false,
  ],
  [
    "another setting value",
    table(" SETTINGS index_granularity = 8192"),
    table(" SETTINGS index_granularity = 1024"),
    false,
  ],
  [
    "a setting without a value",
    table(" SETTINGS index_granularity = 8192, async_insert"),
    table(" SETTINGS async_insert = true, index_granularity = 8192"),
    true,
  ],
  [
    "a setting without a value that is off on the other side",
    table(" SETTINGS async_insert"),
    table(" SETTINGS async_insert = false"),
    false,
  ],
  [
    "parentheses around column expressions and conditions",
    "CREATE TABLE t (`id` UInt32, `a` UInt32 DEFAULT (id + 1), `b` UInt32 ALIAS (id + 1), `m` UInt32 MATERIALIZED (id + 1) CODEC(LZ4), CONSTRAINT c CHECK (id > 0), CONSTRAINT z ASSUME (id > 0)) ENGINE = Memory;",
    "CREATE TABLE t (`id` UInt32, `a` UInt32 DEFAULT id + 1, `b` UInt32 ALIAS id + 1, `m` UInt32 MATERIALIZED id + 1 CODEC(LZ4), CONSTRAINT c CHECK id > 0, CONSTRAINT z ASSUME id > 0) ENGINE = Memory;",
    true,
  ],
  [
    "parentheses that group a part",
    "CREATE TABLE t (`id` UInt32, `a` UInt32 DEFAULT (id + 1) * 2) ENGINE = Memory;",
    "CREATE TABLE t (`id` UInt32, `a` UInt32 DEFAULT id + 1 * 2) ENGINE = Memory;",
    false,
  ],
  [
    "a quoted setting name",
    table(" SETTINGS `async_insert` = 1, index_granularity = 8192"),
    table(' SETTINGS index_granularity = 8192, "async_insert" = 1'),
    true,
  ],
  [
    "parentheses around whole expressions",
    "CREATE TABLE t (`id` UInt32, INDEX i (id) TYPE minmax GRANULARITY 1) ENGINE = SummingMergeTree((id)) PARTITION BY (id % 2) PRIMARY KEY (id) ORDER BY (id) TTL (d + 1) SETTINGS a = 1;",
    "CREATE TABLE t (`id` UInt32, INDEX i id TYPE minmax GRANULARITY 1) ENGINE = SummingMergeTree(id) PARTITION BY id % 2 PRIMARY KEY id ORDER BY id TTL d + 1 SETTINGS a = 1;",
    true,
  ],
  [
    "parentheses around a column of a replicated engine",
    "CREATE TABLE t (`id` UInt32) ENGINE = ReplicatedSummingMergeTree((id)) ORDER BY id;",
    "CREATE TABLE t (`id` UInt32) ENGINE = ReplicatedSummingMergeTree(id) ORDER BY id;",
    true,
  ],
  [
    "parentheses that make a tuple",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY (id, a);",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY id, a;",
    false,
  ],
  [
    "parentheses that group part of an expression",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY (id + 1) * 2;",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY id + 1 * 2;",
    false,
  ],
  [
    "a function call and a column",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY abs(id);",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY abs id;",
    false,
  ],
  [
    "an empty key and none",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY ();",
    "CREATE TABLE t (`id` UInt32) ENGINE = MergeTree ORDER BY;",
    false,
  ],
  [
    "another comment after equal settings",
    table(" SETTINGS index_granularity = 8192 COMMENT 'a'"),
    table(" SETTINGS index_granularity = 8192 COMMENT 'b'"),
    false,
  ],
  [
    "a comment on one side only",
    table(" SETTINGS index_granularity = 8192 COMMENT 'a'"),
    table(" SETTINGS index_granularity = 8192"),
    false,
  ],
  [
    "a comment that looks like a setting",
    table(" SETTINGS index_granularity = 8192 COMMENT ', a = 1'"),
    table(" SETTINGS index_granularity = 8192, a = 1 COMMENT ''"),
    false,
  ],
  [
    "an aggregate state version on one side",
    table("", state("1, uniq, UInt64")),
    table("", state("uniq, UInt64")),
    true,
  ],
  [
    "two different aggregate state versions",
    table("", state("1, uniq, UInt64")),
    table("", state("2, uniq, UInt64")),
    false,
  ],
  [
    "another aggregate function",
    table("", state("1, uniq, UInt64")),
    table("", state("uniqExact, UInt64")),
    false,
  ],
  [
    "a version in a literal",
    table("", "`s` String DEFAULT 'AggregateFunction(1, uniq, UInt8)'"),
    table("", "`s` String DEFAULT 'AggregateFunction(uniq, UInt8)'"),
    false,
  ],
  [
    "parentheses around and inside an array",
    table("", "`a` Array(UInt8) DEFAULT ([(1 + 1), 2, (3)])"),
    table("", "`a` Array(UInt8) DEFAULT [1 + 1, 2, 3]"),
    true,
  ],
  [
    "parentheses around a TTL condition",
    table(" TTL d + toIntervalDay(1) WHERE (id = 0)"),
    table(" TTL d + toIntervalDay(1) WHERE id = 0"),
    true,
  ],
  [
    "parentheses in a projection",
    table("", "`id` UInt32, PROJECTION p (SELECT (id) ORDER BY id)"),
    table("", "`id` UInt32, PROJECTION p (SELECT id ORDER BY id)"),
    true,
  ],
  [
    "parentheses around one operand",
    table("", "`d` DateTime DEFAULT (now()) + toIntervalDay((1))"),
    table("", "`d` DateTime DEFAULT now() + toIntervalDay(1)"),
    true,
  ],
  ...["array", "tuple", "negate", "AggregateFunction"].map(
    (name) =>
      [
        "another grouping in a column named " + name,
        table("", "`" + name + "` UInt32 DEFAULT (id + 1) * 2"),
        table("", "`" + name + "` UInt32 DEFAULT id + (1 * 2)"),
        false,
      ] as const,
  ),
  [
    "a negated number and a negative number",
    table("", "`n` UInt64 DEFAULT cityHash64(-(1))"),
    table("", "`n` UInt64 DEFAULT cityHash64(-1)"),
    false,
  ],
  [
    "a negated number inside a tuple",
    table("", "`n` UInt64 DEFAULT cityHash64((1, -(2)))"),
    table("", "`n` UInt64 DEFAULT cityHash64((1, -2))"),
    false,
  ],
  [
    "parentheses beside a large number",
    table("", "`n` UInt64 DEFAULT (18446744073709551615)"),
    table("", "`n` UInt64 DEFAULT 18446744073709551614"),
    false,
  ],
  [
    "parentheses and an aggregate state version",
    table("", state("1, uniq, UInt64") + ", `n` UInt8 DEFAULT (1)"),
    table("", state("uniq, UInt64") + ", `n` UInt8 DEFAULT 1"),
    true,
  ],
  [
    "tuples that are nested in another way",
    table("", "`a` String DEFAULT toString(((1, 2), 3))"),
    table("", "`a` String DEFAULT toString((1, (2, 3)))"),
    false,
  ],
  [
    "parentheses that group inside an array",
    table("", "`a` Array(UInt8) DEFAULT [(1 + 1) * 2]"),
    table("", "`a` Array(UInt8) DEFAULT [1 + 1 * 2]"),
    false,
  ],
  [
    "a tuple around arrays",
    table("", "`a` Tuple(Array(UInt8), UInt8) DEFAULT ([1], 2)"),
    table("", "`a` Tuple(Array(UInt8), UInt8) DEFAULT [1], 2"),
    false,
  ],
  ...(
    [
      ["an expression", "(id + 1 AS x) + x", "(id + (1 AS x)) + x"],
      ["an array", "length(([1, 2] AS x)) + x[1]", "length([1, (2 AS x)]) + x"],
      ["a tuple", "((1, 2) AS x).1 + x.2", "(1, (2 AS x)).1 + x"],
    ] as const
  ).map(
    ([kind, a, b]) =>
      [
        "an alias on " + kind + " and on a part of it",
        table("", "`y` UInt64 DEFAULT " + a),
        table("", "`y` UInt64 DEFAULT " + b),
        false,
      ] as const,
  ),
  [
    "parentheses around an alias",
    table("", "`y` UInt64 DEFAULT ((id + (1)) AS x) + (x)"),
    table("", "`y` UInt64 DEFAULT (id + 1 AS x) + x"),
    true,
  ],
  [
    "a literal with different spacing",
    table("", "`s` String DEFAULT 'a b'"),
    table("", "`s` String DEFAULT 'a  b'"),
    false,
  ],
  // 26.3 does not store the list of names after the columns.
  ...(
    [
      ["with the names of its columns", "(a, b_1)", true],
      ["with quotes around them", "(`a`, `b_1`)", true],
      ["with other names", "(a, c)", false],
      ["with a name in another case", "(A, b_1)", false],
      ["with the names in another order", "(b_1, a)", false],
      ["with fewer names", "(a)", false],
      ["with more names", "(a, b_1, c)", false],
    ] as const
  ).map(
    ([kind, names, same]) =>
      [
        "a view " + kind,
        fed("(`a` UInt32, `b_1` UInt8) " + names),
        fed("(`a` UInt32, `b_1` UInt8)"),
        same,
      ] as const,
  ),
  [
    "a view with a name that needs quotes",
    fed("(`a b` UInt32, `c\\`d` UInt8) (`a b`, `c\\`d`)"),
    fed("(`a b` UInt32, `c\\`d` UInt8)"),
    true,
  ],
  [
    "a view with another name that needs quotes",
    fed("(`a b` UInt32) (`a  b`)"),
    fed("(`a b` UInt32)"),
    false,
  ],
  [
    "a view with names and another query",
    fed("(`a` UInt32) (a)", "id AS a"),
    fed("(`a` UInt32)", "id"),
    false,
  ],
  [
    "a view with names and another type",
    fed("(`a` UInt32) (a)"),
    fed("(`a` UInt64)"),
    false,
  ],
  [
    "a view with names and another clause",
    fed("(`a` UInt32) (a) DEFINER = x SQL SECURITY DEFINER"),
    fed("(`a` UInt32) DEFINER = y SQL SECURITY DEFINER"),
    false,
  ],
  [
    "a view with names and with parentheses that group nothing",
    fed("(`a` UInt32) (a)", "((id) + 1) AS a"),
    fed("(`a` UInt32)", "id + 1 AS a"),
    true,
  ],
] as const)("compares %s", ([, a, b, same]) =>
  Effect.gen(function* () {
    expect(yield* sameDefinition(a, b, inferred)).toBe(same);
    // Order carries no meaning, except that only replay can add a version.
    expect(
      yield* sameDefinition(b, a, { ...inferred, replayed: "second" }),
    ).toBe(same);
  }),
);

it.effect.each(["DEFINER", "AS", "SQL", "EMPTY", "COMMENT"])(
  "reads who runs a view with a column called %s",
  (name) =>
    Effect.gen(function* () {
      for (const names of ["", ` (${name})`]) {
        const list = `(\`${name}\` UInt32)${names}`;
        const plain = fed(list, `id AS ${name}`);
        const parts = yield* viewParts(plain);
        expect(parts?.securityAt).toEqual([]);
        expect(parts).toMatchObject({
          empty: false,
          select: `SELECT id AS ${name} FROM s`,
        });
        const clause = "DEFINER = u SQL SECURITY DEFINER";
        const stated = fed(`${list} ${clause}`, `id AS ${name}`);
        expect(yield* withSecurity(plain, clause)).toBe(stated);
        expect((yield* viewParts(stated))?.security).toBe(clause);
        expect(yield* withSecurity(stated, "")).toBe(plain);
      }
    }),
);

it.effect("compares nested aggregate state types", () =>
  Effect.gen(function* () {
    const nested = (v: string) => `Map(String, AggregateFunction(${v}uniq, A))`;
    const same = (a: string, b: string, versions?: "declared") =>
      sameType(a, b, versions ? { ...inferred, versions } : inferred);
    expect(yield* same(nested("1, "), nested(""))).toBe(true);
    expect(yield* same(nested("1, "), nested("2, "))).toBe(false);
    // Only replay adds a version, and only if the migration names none.
    expect(yield* same(nested(""), nested("2, "))).toBe(false);
    expect(yield* same(nested("2, "), nested(""), "declared")).toBe(false);
    expect(yield* same(nested("2, "), nested("2, "), "declared")).toBe(true);
    expect(yield* same("UInt8", "UInt16")).toBe(false);
  }),
);

it.effect.each([
  ["at the end", ` SETTINGS index_granularity = 8192, ${injected}`],
  [
    "between others",
    ` SETTINGS index_granularity = 8192, ${injected}, ttl_only_drop_parts = 1`,
    " SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1",
  ],
  [
    "before a comment",
    ` SETTINGS index_granularity = 8192, ${injected} COMMENT 'é ✓'`,
    " SETTINGS index_granularity = 8192 COMMENT 'é ✓'",
  ],
  ["as the only settings", ` SETTINGS ${injected}`, ""],
  [
    "only with the values that replay adds",
    " SETTINGS auto_statistics_types = 'tdigest', default_compression_codec = 'ZSTD(3)'",
    " SETTINGS auto_statistics_types = 'tdigest', default_compression_codec = 'ZSTD(3)'",
  ],
] as const)(
  "removes injected settings %s",
  ([, tail, expected = " SETTINGS index_granularity = 8192"]) =>
    Effect.gen(function* () {
      expect(yield* withoutInjected(table(tail))).toBe(table(expected));
    }),
);

it.effect("compares state versions exactly where a migration names one", () =>
  Effect.gen(function* () {
    const create = (target: string, columns: string) => ({
      kind: "create",
      target,
      sql: `CREATE TABLE ${target} (${columns}) ENGINE = Memory`,
    });
    const swap = { kind: "exchangeTables", target: "a", to: "t", sql: "" };
    const make = (version: string): Snapshot => [
      {
        name: "t",
        engine: "MergeTree",
        sql: table("", state(version + "uniq, UInt64")),
        columns: [["u", `AggregateFunction(${version}uniq, UInt64)`]],
      },
    ];
    const steps = [
      {
        kind: "create",
        target: "a",
        sql: `CREATE TABLE a (${state("2, uniq, UInt64")}) ENGINE = Memory`,
      },
      { kind: "renameTable", target: "a", to: "t", sql: "RENAME TABLE a TO t" },
    ] as unknown as MigrationSteps;
    expect(yield* align(make("2, "), make(""), steps)).toEqual(make(""));
    expect(yield* align(make("2, "), make("2, "), steps)).toEqual(make("2, "));
    // A swap gives the version to the other name.
    const versioned = state("2, uniq, UInt64");
    const plain = state("uniq, UInt64");
    const follows = (...found: object[]) =>
      align(make("2, "), make(""), found as unknown as MigrationSteps);
    expect(
      yield* follows(create("a", versioned), create("t", plain), swap),
    ).toEqual(make(""));
    expect(
      yield* follows(create("a", plain), create("t", versioned), swap),
    ).toEqual(make("2, "));
    // So do the columns that ADD COLUMN IF NOT EXISTS can find in place.
    const add = {
      kind: "addColumn",
      target: "t",
      sql: `ALTER TABLE t ADD COLUMN IF NOT EXISTS ${versioned}`,
    };
    expect(
      yield* follows(create("a", plain), create("t", "id UInt8"), swap, add),
    ).toEqual(make("2, "));
    expect(
      yield* follows(create("a", "id UInt8"), create("t", plain), swap, add),
    ).toEqual(make(""));
    // A CREATE that finds its table in place names nothing.
    const skipped = [
      { kind: "create", target: "t", sql: "CREATE TABLE t (id UInt32)" },
      { ...steps[0]!, target: "t" },
    ] as unknown as MigrationSteps;
    expect(yield* align(make("2, "), make(""), skipped)).toEqual(make("2, "));
    // Neither does an ADD COLUMN that finds its column in place.
    for (const conditional of ["IF NOT EXISTS", "IF /* x */ NOT EXISTS"]) {
      const added = [
        {
          kind: "create",
          target: "t",
          sql: `CREATE TABLE t (id UInt8, ${state("uniq, UInt64")}) ENGINE = Memory`,
        },
        {
          kind: "addColumn",
          target: "t",
          sql: `ALTER TABLE t ADD COLUMN ${conditional} ${state("2, uniq, UInt64")}`,
        },
      ] as unknown as MigrationSteps;
      expect(yield* align(make("2, "), make(""), added)).toEqual(make("2, "));
    }
    for (const [columns, addition] of [
      ["n Nested(k UInt8)", "`n.k` Array(AggregateFunction(2, uniq, UInt64))"],
      ["x UInt8", "x UInt8 DEFAULT `plus`(1, 2)"],
      ["`n.k` Array(UInt8)", "n AggregateFunction(2, uniq, UInt64)"],
    ]) {
      const added = [
        {
          kind: "create",
          target: "t",
          sql: `CREATE TABLE t (${state("uniq, UInt64")}, ${columns}) ENGINE = Memory`,
        },
        {
          kind: "addColumn",
          target: "t",
          sql: `ALTER TABLE t ADD COLUMN IF NOT EXISTS ${addition}`,
        },
      ] as unknown as MigrationSteps;
      expect(yield* align(make("2, "), make(""), added)).toEqual(make("2, "));
    }
    // Nor does an index, even if its expression quotes a function.
    const indexed = [
      {
        kind: "create",
        target: "t",
        sql: `CREATE TABLE t (id UInt8, ${state("uniq, UInt64")}) ENGINE = Memory`,
      },
      {
        kind: "addIndex",
        target: "t",
        sql: "ALTER TABLE t ADD INDEX i `plus`(1, id) TYPE minmax",
      },
    ] as unknown as MigrationSteps;
    expect(yield* align(make("2, "), make(""), indexed)).toEqual(make("2, "));
    // A live definition can also be the expected side.
    expect(yield* align(make(""), make("1, "), [], "second")).toEqual(make(""));
  }),
);

it.effect(
  "reads declared settings with and without the engine equals sign",
  () =>
    Effect.gen(function* () {
      for (const engine of ["ENGINE = MergeTree", "ENGINE MergeTree"])
        for (const setting of [
          "auto_statistics_types = ''",
          "default_compression_codec = 'LZ4'",
        ])
          expect([
            ...(yield* settingNames(
              `CREATE TABLE settings (id UInt32, settings String) ${engine} ORDER BY settings SETTINGS ${setting}`,
            )),
          ]).toEqual([setting.split(" ")[0]]);
    }),
);

it.effect("writes settings in one order", () =>
  Effect.gen(function* () {
    const sorted = table(
      " SETTINGS index_granularity = 1, a = 'x, y', b = 2 COMMENT 'c'",
    );
    for (const tail of [
      " SETTINGS b = 2, a = 'x, y', index_granularity = 1 COMMENT 'c'",
      " SETTINGS index_granularity = 1, a = 'x, y', b = 2 COMMENT 'c'",
    ])
      expect(yield* keepSettings(table(tail))).toBe(sorted);
  }),
);

it.effect("keeps an injected setting that the migration declares", () =>
  Effect.gen(function* () {
    const source =
      "CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id SETTINGS auto_statistics_types = ''";
    expect(yield* settingNames(source)).toEqual(
      new Set(["auto_statistics_types"]),
    );
    const steps = [
      { kind: "create", target: "a", sql: source },
      { kind: "renameTable", target: "a", to: "t", sql: "" },
    ] as unknown as MigrationSteps;
    const [result] = yield* replayed(
      [
        {
          name: "t",
          engine: "MergeTree",
          sql: table(` SETTINGS index_granularity = 8192, ${injected}`),
          columns: [],
        },
      ],
      steps,
    );
    expect(result!.sql).toBe(
      table(" SETTINGS index_granularity = 8192, auto_statistics_types = ''"),
    );
  }),
);

it.effect("follows declared settings through a swap", () =>
  Effect.gen(function* () {
    const create = (name: string, tail = "") =>
      `CREATE TABLE ${name} (id UInt32) ENGINE = MergeTree ORDER BY id${tail}`;
    const declared = " SETTINGS auto_statistics_types = ''";
    const steps = [
      { kind: "create", target: "a", sql: create("a", declared) },
      { kind: "create", target: "t", sql: create("t") },
      { kind: "exchangeTables", target: "a", to: "t", sql: "" },
    ] as unknown as MigrationSteps;
    const found = yield* replayed(
      ["a", "t"].map((name) => ({
        name,
        engine: "MergeTree",
        sql: create(name, " SETTINGS " + injected) + ";",
        columns: [],
      })),
      steps,
    );
    expect(found.map((t) => t.sql)).toEqual([
      create("a") + ";",
      create("t", declared) + ";",
    ]);
  }),
);

it.effect("follows the settings that later statements name", () =>
  Effect.gen(function* () {
    const steps = [
      {
        kind: "create",
        target: "a",
        sql: "CREATE TABLE a (id UInt32) ENGINE = MergeTree ORDER BY id SETTINGS auto_statistics_types = ''",
      },
      {
        kind: "modifySetting",
        target: "a",
        sql: "ALTER TABLE a MODIFY SETTING `default_compression_\\x63odec` = 'LZ4'",
      },
      { kind: "renameTable", target: "a", to: "t", sql: "" },
      {
        kind: "resetSetting",
        target: "t",
        sql: "ALTER TABLE t RESET SETTING auto_statistics_types",
      },
    ] as unknown as MigrationSteps;
    const sql = table(` SETTINGS index_granularity = 8192, ${injected}`);
    const [result] = yield* replayed(
      [{ name: "t", engine: "MergeTree", sql, columns: [] }],
      steps,
    );
    expect(result!.sql).toBe(
      table(
        " SETTINGS index_granularity = 8192, default_compression_codec = 'LZ4'",
      ),
    );
  }),
);

it.effect("gives an equal object the expected text, and only that one", () =>
  Effect.gen(function* () {
    const make = (version: string, extra = ""): Snapshot => [
      {
        name: "t",
        engine: "MergeTree",
        sql: table(extra, state(version + "uniq, UInt64")),
        columns: [["u", `AggregateFunction(${version}uniq, UInt64)`]],
      },
    ];
    expect(yield* align(make("1, "), make(""), [])).toEqual(make("1, "));
    // A drifted table keeps its text but not a spurious column difference.
    const [drifted] = yield* align(make("1, "), make("", " COMMENT 'x'"), []);
    expect(drifted!.sql).toBe(make("", " COMMENT 'x'")[0]!.sql);
    expect(drifted!.columns).toEqual(make("1, ")[0]!.columns);
  }),
);

const view = (type: string, select = "SELECT sum(n) AS s FROM e") =>
  [
    {
      name: "v",
      engine: "MaterializedView",
      sql: `CREATE MATERIALIZED VIEW v TO d (\`s\` ${type}) AS ${select};`,
      columns: [["s", type]],
    },
  ] as const satisfies Snapshot;
const source = (list = "") =>
  [
    {
      kind: "view",
      target: "v",
      sql: `CREATE MATERIALIZED VIEW v TO d ${list} AS SELECT sum(n) AS s FROM e`,
    },
  ] as unknown as MigrationSteps;

it.effect.each([
  "ENGINE = MergeTree ORDER BY to + 1",
  "(`x` UInt8, to UInt8) ENGINE = MergeTree ORDER BY x",
  "ENGINE = MergeTree PARTITION BY to ORDER BY tuple()",
  "DEFINER = to SQL SECURITY DEFINER",
  "EMPTY",
])("finds no TO table in a view with %s", (clauses) =>
  Effect.gen(function* () {
    for (const refresh of ["", "REFRESH EVERY 1 DAY APPEND "])
      expect(
        yield* viewParts(
          `CREATE MATERIALIZED VIEW v ${refresh}${clauses} AS SELECT id AS to FROM s`,
        ),
      ).toBeUndefined();
  }),
);

// A user can have the name of a clause, and a default can contain commas.
it.effect.each([
  ["DEFINER = empty SQL SECURITY DEFINER", false, "empty"],
  ["DEFINER empty", false, "empty"],
  ["DEFINER as EMPTY", true, "as"],
  ["DEFINER sql SQL SECURITY DEFINER EMPTY", true, "sql"],
  ["SQL SECURITY DEFINER DEFINER definer", false, "definer"],
  ["(id UInt32 DEFAULT [1, 2, 3][1]) EMPTY", true, undefined],
  ["(m Array(UInt8) DEFAULT [length([1, 2]), 3], n UInt8)", false, undefined],
  ["DEFINER = CURRENT_USER EMPTY", true, undefined],
  ["COMMENT 'EMPTY DEFINER = a'", false, undefined],
] as const)("reads %s as the parser does", ([clauses, empty, definer]) =>
  Effect.gen(function* () {
    const sql = `CREATE MATERIALIZED VIEW v REFRESH EVERY 1 DAY APPEND TO x ${clauses} AS SELECT id FROM s`;
    expect(yield* viewParts(sql)).toMatchObject({ empty, definer });
    expect(yield* misreadView(sql, yield* parseSql(sql))).toBe(false);
    expect(yield* emptyView(sql)).toMatch(/ EMPTY AS SELECT id FROM s$/);
  }),
);

it.effect("finds the TO table after views with the names of clauses", () =>
  Effect.gen(function* () {
    expect(
      yield* viewParts(
        "CREATE MATERIALIZED VIEW empty REFRESH EVERY 1 DAY DEPENDS ON engine, to, sql APPEND TO definer AS SELECT id AS to FROM s",
      ),
    ).toMatchObject({ destination: "definer" });
  }),
);

it.effect("reads the column list and query of a view", () =>
  Effect.gen(function* () {
    expect(
      yield* viewParts(
        "CREATE MATERIALIZED VIEW v TO d (`a b` Tuple(x UInt8, y String), `c` Nullable(DateTime64(3))) DEFINER = u SQL SECURITY DEFINER AS WITH 1 AS q SELECT q;",
      ),
    ).toMatchObject({
      columns: [
        { name: "a b", type: "Tuple(x UInt8, y String)" },
        { name: "c", type: "Nullable(DateTime64(3))" },
      ],
      select: "WITH 1 AS q SELECT q",
    });
  }),
);

it.effect.each([
  ["the server infers the stored type", "", "UInt64", undefined, true],
  ["the server infers another type", "", "UInt32", undefined, false],
  [
    "the migration declares the list",
    "(s Float64)",
    "UInt64",
    undefined,
    false,
  ],
  ["the query differs", "", "UInt64", "SELECT max(n) AS s FROM e", false],
] as const)(
  "compares inferred view types when %s",
  ([, list, inferred, select, same]) =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const db = {
        rows: (sql: string) => {
          queries.push(sql);
          return Effect.succeed([{ name: "s", type: inferred }]);
        },
      } as unknown as Pick<DatabaseShape, "rows">;
      const live = view("UInt64", select);
      const expected = view("Float64");
      expect(yield* alignLive(db, expected, source(list), live)).toEqual(
        same ? expected : live,
      );
      expect(queries).toEqual(
        list || select
          ? []
          : [
              "DESCRIBE TABLE (SELECT * FROM (SELECT sum(n) AS s FROM e\n) SETTINGS enable_global_with_statement = 1)",
            ],
      );
    }),
);

it.effect("reads an inferred type exactly if DESCRIBE cannot show it", () =>
  Effect.gen(function* () {
    const type = (name: string) => `Enum8('${name}' = 1)`;
    const compare = (stored: string, inferred: string | undefined) =>
      alignLive(
        {
          rows: (sql: string) =>
            sql.startsWith("DESCRIBE")
              ? Effect.succeed([{ name: "s", type: type("\uFFFD") }])
              : inferred === undefined
                ? Effect.fail(new Error("refused"))
                : Effect.succeed([{ type: `Array(Array(${type(inferred)}))` }]),
        } as unknown as Pick<DatabaseShape, "rows">,
        view("Float64"),
        source(),
        view(type(stored)),
      );
    const same = view("Float64");
    expect(yield* compare("\\xFF", "\\xFF")).toEqual(same);
    expect(yield* compare("\uFFFD", "\uFFFD")).toEqual(same);
    for (const [stored, inferred] of [
      ["\uFFFD", "\\xFF"],
      ["\\xFF", "\uFFFD"],
      ["\\xFF", "\\xFE"],
    ] as const)
      expect(yield* compare(stored, inferred)).toEqual(view(type(stored)));
    expect(String(yield* Effect.flip(compare("\uFFFD", undefined)))).toContain(
      "Cannot read the type of s",
    );
  }),
);

it.effect("compares the declared columns of a view by their bytes", () =>
  Effect.gen(function* () {
    const outdated = (declared: string, returned: string) =>
      outdatedColumns(
        {
          rows: (sql: string) =>
            Effect.succeed(
              sql.startsWith("DESCRIBE")
                ? [{ name: "a\uFFFD", type: "Enum8('\uFFFD' = 1)" }]
                : [{ type: `Array(Array(Enum8('${returned}' = 1)))` }],
            ),
        } as unknown as Pick<DatabaseShape, "rows">,
        `CREATE VIEW v (\`a\\xFF\` Enum8('${declared}' = 1)) AS SELECT * FROM s`,
      );
    expect(yield* outdated("\\xFF", "\\xFF")).toBeUndefined();
    expect(yield* outdated("\\xFF", "\\xFE")).toContain("It has a");
  }),
);

it.effect("keeps a view difference when the server cannot describe it", () =>
  Effect.gen(function* () {
    const db = {
      rows: () => Effect.fail(new Error("refused")),
    } as unknown as Pick<DatabaseShape, "rows">;
    const live = view("UInt64");
    expect(yield* alignLive(db, view("Float64"), source(), live)).toEqual(live);
  }),
);

it.effect.each([
  ["a AggregateFunction(2, uniq, UInt64)", true],
  ["a `AggregateFunction`(2, uniq, UInt64)", true],
  ['a "AggregateFunction"(0, uniq, UInt64)', true],
  ["a AggregateFunction(/* v */ 0x2, uniq, UInt64)", true],
  ["a AggregateFunction(uniq, UInt64)", false],
  ["a AggregateFunction(quantiles(0.5, 0.9), UInt64)", false],
  ["a Decimal(9, 2)", false],
] as const)("finds a declared state version in %s", ([column, declared]) =>
  Effect.gen(function* () {
    expect(
      yield* namesStateVersion(
        "CREATE TABLE t (id UInt8, " +
          column +
          ") ENGINE = MergeTree ORDER BY id",
      ),
    ).toBe(declared);
  }),
);

it.effect("reads declared settings however their names are written", () =>
  Effect.gen(function* () {
    const names = yield* settingNames(
      "CREATE TABLE t (id UInt32) ENGINE=MergeTree ORDER BY id SETTINGS `default_compression_\\x63odec` = 'LZ4', \"async_insert\" = 1",
    );
    expect(names.has("default_compression_codec")).toBe(true);
    expect(names.has("async_insert")).toBe(true);
  }),
);

it.effect.each([
  [
    "SELECT x FROM t WHERE enable_global_with_statement = toUInt8(0)",
    "SELECT x FROM t WHERE enable_global_with_statement = toUInt8(0)",
  ],
  [
    "SELECT 'é' FROM (SELECT 1 SETTINGS max_threads = 2, `enable_global_with_statement` = false) SETTINGS distributed_ddl_task_timeout = -1, enable_global_with_statement = 0, max_threads = 1",
    "SELECT 'é' FROM (SELECT 1 SETTINGS max_threads = 2, `enable_global_with_statement` = 1) SETTINGS distributed_ddl_task_timeout = -1, enable_global_with_statement = 1, max_threads = 1",
  ],
] as const)("only changes the setting in %s", ([query, expected]) =>
  Effect.gen(function* () {
    expect(yield* withGlobalWith(query)).toBe(expected);
  }),
);

// A view without a TO table. Key columns can have the names of clauses.
const own = (tail: string, columns = "(`as` UInt32, `sql` String)") =>
  `CREATE MATERIALIZED VIEW v ${columns} ENGINE = MergeTree ORDER BY (as, sql)${tail} AS SELECT id AS as, s AS sql FROM s`;
it.effect.each([
  ["nothing", "", undefined, []],
  ["settings", " SETTINGS index_granularity = 1", undefined, ["1"]],
  [
    "TTL, settings and a user",
    " TTL toDate(as) SETTINGS index_granularity = 2 DEFINER = `a b` SQL SECURITY DEFINER",
    "DEFINER = `a b` SQL SECURITY DEFINER",
    ["2"],
  ],
  ["a comment", " COMMENT 'AS SELECT DEFINER = x'", undefined, []],
] as const)(
  "reads a view that keeps its rows, with %s",
  ([, tail, security, values]) =>
    Effect.gen(function* () {
      const sql = own(tail);
      const parts = yield* storedParts(sql);
      expect(parts).toMatchObject({
        security,
        select: "SELECT id AS as, s AS sql FROM s",
      });
      expect(yield* viewParts(sql)).toBeUndefined();
      expect((yield* securityOf(sql))?.security).toBe(security);
      const tokens = yield* editorTokens(sql);
      expect(
        (storageSettings(tokens)?.entries ?? []).map(({ value }) => value),
      ).toEqual(values);
      // The table brings its columns and its engine, and nothing else.
      expect(
        yield* withStorage(
          sql,
          "CREATE TABLE `.inner_id.x` (`as` UInt64) ENGINE = Memory COMMENT 'AS SELECT';",
        ),
      ).toBe(
        "CREATE MATERIALIZED VIEW v (`as` UInt64) ENGINE = Memory" +
          tail.replace(/^.*?(?= DEFINER| COMMENT|$)/, "") +
          " AS SELECT id AS as, s AS sql FROM s",
      );
    }),
);
it.effect.each([
  "CREATE MATERIALIZED VIEW v TO d (`id` UInt32) AS SELECT id FROM s",
  "CREATE MATERIALIZED VIEW v REFRESH EVERY 1 DAY (`id` UInt32) ENGINE = Memory AS SELECT id FROM s",
  "CREATE VIEW v (`id` UInt32) AS SELECT id FROM s",
  "CREATE TABLE v (`id` UInt32) ENGINE = Memory AS SELECT id FROM s",
])("takes %s for no such view", (sql) =>
  Effect.gen(function* () {
    expect(yield* storedParts(sql)).toBeUndefined();
  }),
);
