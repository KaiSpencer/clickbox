import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readDictionary, takenAway } from "./dictionary.ts";
import {
  classifyMigration,
  editorTokens,
  migrationStatements,
} from "./lexer.ts";
import { parseSql, type SqlSyntaxError } from "./parser.ts";

const source = (value: string, rest = "LAYOUT(FLAT()) LIFETIME(300)") =>
  `CREATE DICTIONARY d (id UInt64, name String) PRIMARY KEY id SOURCE(${value}) ${rest}`;
const local = source("CLICKHOUSE(TABLE 'src')");

const classify = (file: string) =>
  Effect.flatMap(migrationStatements(file), (statements) =>
    Effect.forEach(statements, classifyMigration),
  );

it.effect.each<readonly [string, string, string | undefined]>([
  ["a local table", local, "src"],
  [
    "any case, order and spacing, and comments between the clauses",
    "create /* a */ dictionary d (`id` UInt64, \"v\" Array(Nullable(Enum8('a' = -1))) default [] injective, n Int8 DEFAULT -1) -- b\n lifetime(min 0 max 5) comment 'c' layout(complex_key_hashed(shards 10)) source(ClickHouse(name lc user 'u' table 'src' update_field 'v' update_lag 5)) primary key (id, v);",
    "src",
  ],
  [
    "PostgreSQL",
    source("POSTGRESQL(NAME `pg` SCHEMA 's' TABLE 'users' WHERE 'id > 1')"),
    undefined,
  ],
  ["MySQL", source("MYSQL(NAME 'my' DB 'x' TABLE 'users')"), undefined],
  ["HTTP", source("HTTP(NAME ht FORMAT 'TSV')"), undefined],
  [
    "a range",
    source(
      "MYSQL(NAME my TABLE 't')",
      "LAYOUT(RANGE_HASHED(range_lookup_strategy 'max')) RANGE(MIN id MAX name) LIFETIME(0)",
    ),
    undefined,
  ],
])("reads %s", ([, sql, table]) =>
  Effect.gen(function* () {
    const [step] = yield* classify(sql);
    expect(step).toMatchObject({ kind: "dictionary", target: "d" });
    expect((step as { source?: string }).source).toBe(table);
  }),
);

const secret = "TOPSECRET";
const password = `PASSWORD '${secret}'`;
const inline = source(`MYSQL(NAME my ${password} TABLE 't')`);
it.effect.each<readonly [string, string, RegExp]>([
  ["a password", inline, /^SOURCE\(MYSQL\(…\)\) cannot have PASSWORD\. /],
  [
    "a password in lower case",
    source(`ClickHouse(user 'u' password '${secret}' table 'src')`),
    /cannot have PASSWORD/,
  ],
  [
    "a password in a heredoc",
    source(`CLICKHOUSE(TABLE 'src' PASSWORD $$${secret}$$)`),
    /cannot have PASSWORD/,
  ],
  [
    "a heredoc as an allowed value",
    source(`CLICKHOUSE(TABLE $a$${secret}$a$)`),
    /Cannot read SOURCE/,
  ],
  [
    "comments around a password",
    source(`CLICKHOUSE(TABLE 'src' /* x */ PASSWORD -- y\n '${secret}')`),
    /cannot have PASSWORD/,
  ],
  [
    "a password in a comment of the source",
    source(`CLICKHOUSE(TABLE 'src' /* ${password} */)`),
    /Move the comment out of SOURCE/,
  ],
  [
    "a quoted key",
    source(`CLICKHOUSE(TABLE 'src' "PASSWORD" '${secret}')`),
    /cannot have one of these options/,
  ],
  [
    "a value as a key",
    source(`CLICKHOUSE(TABLE 'src' ${secret} 'x')`),
    /cannot have one of these options/,
  ],
  [
    "a URL",
    source(`HTTP(URL 'http://u:${secret}@h/' FORMAT 'TSV')`),
    /cannot have URL/,
  ],
  [
    "nested headers",
    source(
      `HTTP(NAME ht HEADERS(HEADER(NAME 'a' VALUE '${secret}')) FORMAT 'TSV')`,
    ),
    /cannot have HEADERS/,
  ],
  [
    "nested parentheses as a value",
    source(`MYSQL(NAME my TABLE ((('${secret}'))))`),
    /Cannot read SOURCE/,
  ],
  [
    "two values",
    source(`MYSQL(NAME my TABLE 't' '${secret}')`),
    /one of these options/,
  ],
  [
    "a key twice",
    source(`MYSQL(NAME my TABLE 't' TABLE '${secret}')`),
    /has TABLE more than once/,
  ],
  [
    "another source",
    source(`MONGODB(URI 'mongodb://u:${secret}@h/')`),
    /SOURCE\(MONGODB\(…\)\) is not supported/,
  ],
  [
    "an unknown source",
    source(`${secret}(TABLE 't')`),
    /^This SOURCE is not supported/,
  ],
  [
    "two sources",
    source("MYSQL(NAME my)", `SOURCE(MYSQL(${password})) LAYOUT(FLAT())`),
    /Cannot read the clauses/,
  ],
  [
    "a query",
    source(`CLICKHOUSE(QUERY 'SELECT ''${secret}''')`),
    /cannot have QUERY/,
  ],
  [
    "a table in another database",
    source(`CLICKHOUSE(TABLE '${secret}.t')`),
    /plain name of a table/,
  ],
  [
    "no collection",
    source(`POSTGRESQL(TABLE '${secret}')`),
    /needs NAME with a named collection/,
  ],
  [
    "SETTINGS",
    `${local} SETTINGS(format_x = '${secret}')`,
    /SETTINGS is not supported/,
  ],
  [
    "another layout",
    source("MYSQL(NAME my)", `LAYOUT(CACHE(SIZE_IN_CELLS '${secret}'))`),
    /LAYOUT\(CACHE\(…\)\) is not supported/,
  ],
  [
    "an unknown layout",
    source("MYSQL(NAME my)", `LAYOUT(POLYGON_${secret}())`),
    /^This LAYOUT is not supported/,
  ],
  [
    "the wrong keyword and an unknown source",
    source(`OTHER(${password})`).replace("DICTIONARY", "DICTIONRY"),
    /contains the definition of a dictionary/,
  ],
  [
    "OR REPLACE",
    inline.replace("CREATE", "CREATE OR REPLACE"),
    /^SOURCE\(MYSQL\(…\)\) cannot have PASSWORD\. /,
  ],
  [
    "IF NOT EXISTS",
    inline.replace("DICTIONARY", "DICTIONARY IF NOT EXISTS"),
    /IF NOT EXISTS is not supported/,
  ],
  [
    "another database",
    inline.replace("d (", `${secret}.d (`),
    /Database qualifiers/,
  ],
  [
    "a missing parenthesis",
    source(`MYSQL(NAME my TABLE '${secret}'`),
    /Cannot read|cannot have/,
  ],
  [
    "a missing comma",
    inline.replace("UInt64,", "UInt64"),
    /Cannot read the columns/,
  ],
  [
    "something after the end",
    `${local} ${password}`,
    /Cannot read the clauses/,
  ],
  ["an unclosed string", inline.replace("'t'", "'t"), /^Invalid SQL token$/],
  ["ATTACH", inline.replace("CREATE", "ATTACH"), /contains the definition/],
  [
    "quoted keywords",
    inline.replace("CREATE DICTIONARY", 'CREATE "DICTIONARY"'),
    /contains the definition/,
  ],
  [
    "one among several statements",
    `CREATE TABLE t (id UInt8) ENGINE=Memory;\n${inline};\nDROP TABLE t;`,
    /cannot have PASSWORD/,
  ],
  [
    "a reload",
    `SYSTEM RELOAD DICTIONARY "${secret}"`,
    /run this yourself: SYSTEM RELOAD DICTIONARY <name>$/,
  ],
])("refuses %s without quoting it", ([, sql, reason]) =>
  Effect.gen(function* () {
    expect(sql).toContain(secret);
    const error = String(yield* Effect.flip(classify(sql)));
    expect(error).toMatch(reason);
    expect(error).not.toContain(secret);
  }),
);

it.effect.each<readonly [string, string]>([
  ["quoted keywords", inline.replace("DICTIONARY", '"DICTIONARY"')],
  ["the wrong keyword", inline.replace("DICTIONARY", "DICTIONRY")],
  ["the keyword of a table", inline.replace("DICTIONARY", "TABLE")],
  [
    "a missing semicolon before it",
    `CREATE TABLE t (id UInt8) ENGINE=Memory\n${inline}`,
  ],
  ["an unclosed string", inline.replace("'t'", "'t")],
  [
    "comments and the wrong keyword",
    source(`MYSQL /* x */ (${password})`)
      .replace("DICTIONARY", "DICTIONRY")
      .replace("SOURCE", "SOURCE -- x\n"),
  ],
  [
    "an unknown source and the wrong keyword",
    source(`OTHER(${password})`).replace("DICTIONARY", "DICTIONRY"),
  ],
  [
    "two wrong keywords",
    source(`MYSQL(PASSWORD /**/ '${secret}')`)
      .replace("DICTIONARY", "DICTIONRY")
      .replace("SOURCE", "SORCE"),
  ],
  [
    "a URL without the parenthesis",
    `CREATE DICTIONRY d (id UInt64) PRIMARY KEY id SOURCE HTTP(URL 'https://u:${secret}@h')`,
  ],
  [
    "a URL after a name that is a keyword",
    `CREATE DICTIONRY d (view UInt64) PRIMARY KEY view SOURCE(HTTP(URL 'https://u:${secret}@h'))`,
  ],
  ["a wrong first word", inline.replace("CREATE", "CRAETE")],
  ["a comment before it", `-- SELECT\n${inline.replace("CREATE", "CRAETE")}`],
  [
    "a query before one with several mistakes",
    `SELECT 1;\n${inline.replace("CREATE", "CEATE").replace("SOURCE(", "SOURCE ) ")}`,
  ],
  ["a query before it", `SELECT 1\n${inline}`],
])("keeps %s out of a syntax error", ([, sql]) =>
  Effect.gen(function* () {
    const { message } = (yield* Effect.flip(parseSql(sql))) as SqlSyntaxError;
    expect(message).toMatch(/Syntax error.*Clickbox does not show this SQL/);
    expect(message).not.toContain(secret);
    const other = yield* Effect.flip(parseSql("SELECT source FROM (events"));
    expect(String(other)).toContain("(events");
  }),
);

it.effect.each([
  ["CLICKHOUSE(NAME lc TABLE 'src')", "lc"],
  ["MYSQL(NAME `my-lc` TABLE 't')", "my-lc"],
  ["CLICKHOUSE(TABLE 'src')", undefined],
] as const)("knows the collection of %s", ([from, collection]) =>
  Effect.gen(function* () {
    const [step] = yield* classify(source(from));
    expect((step as { collection?: string }).collection).toBe(collection);
  }),
);

it.effect.each([
  [
    "create",
    "CREATE TABLE t (id UInt64, source String, INDEX source (lower(source)) TYPE bloom_filter GRANULARITY 1) ENGINE=MergeTree ORDER BY id",
  ],
  [
    "addIndex",
    "ALTER TABLE t ADD INDEX source (lower(source)) TYPE bloom_filter GRANULARITY 1",
  ],
  [
    "addProjection",
    "ALTER TABLE t ADD PROJECTION source (SELECT (a), count() GROUP BY a)",
  ],
] as const)("accepts %s with something named source", ([kind, sql]) =>
  Effect.gen(function* () {
    expect(yield* classify(sql)).toMatchObject([{ kind }]);
  }),
);

it.effect("names a number that is too large without the number", () =>
  Effect.gen(function* () {
    const { message } = (yield* Effect.flip(
      parseSql(
        "CREATE TABLE t (n UInt64 DEFAULT 18446744073709551616) ENGINE=Memory",
      ),
    )) as SqlSyntaxError;
    expect(message).toBe("Syntax error: Not a valid unsigned integer.");
  }),
);

it.effect("reads what a server returns, and nothing with a hidden value", () =>
  Effect.gen(function* () {
    const read = (sql: string) =>
      Effect.map(editorTokens(sql), (tokens) => readDictionary(tokens, true));
    const live = (source: string) =>
      `CREATE DICTIONARY app.d (\`id\` UInt64, \`name\` String DEFAULT 'x') PRIMARY KEY id SOURCE(${source}) LIFETIME(MIN 0 MAX 300) LAYOUT(FLAT()) COMMENT 'c'`;
    expect(yield* read(live("CLICKHOUSE(NAME lc TABLE 'src')"))).toMatchObject({
      name: "d",
      table: "src",
      columns: ["id", "name"],
    });
    for (const source of [
      "CLICKHOUSE(USER 'u' PASSWORD '[HIDDEN]' TABLE 'src')",
      "HTTP(URL 'http://[HIDDEN]@h/x' FORMAT 'TSV')",
    ])
      expect(yield* read(live(source))).toHaveProperty("refused");
    expect(yield* read(`${local}; ${password}`)).toHaveProperty("refused");
  }),
);

it.effect("reads the empty source of a replay, and only there", () =>
  Effect.gen(function* () {
    const read = (source: string, live: boolean) =>
      Effect.map(
        editorTokens(
          `CREATE DICTIONARY d (id UInt64, a String) PRIMARY KEY id SOURCE(${source}) LAYOUT(FLAT()) LIFETIME(1)`,
        ),
        (tokens) => "refused" in readDictionary(tokens, live),
      );
    expect(yield* read("NULL()", true)).toBe(false);
    expect(yield* read("NULL()", false)).toBe(true);
    expect(yield* read("NULL(PASSWORD 'x')", true)).toBe(true);
  }),
);

it.effect("knows what a new definition takes away", () =>
  Effect.gen(function* () {
    const read = (columns: string, key: string, layout: string, rest = "") =>
      Effect.map(
        editorTokens(
          `CREATE OR REPLACE DICTIONARY d (${columns}) PRIMARY KEY ${key} SOURCE(MYSQL(NAME c TABLE 't')) LAYOUT(${layout}) ${rest} LIFETIME(1)`,
        ),
        (tokens) => {
          const found = readDictionary(tokens);
          if ("refused" in found) throw Error(found.refused);
          return found;
        },
      );
    const columns = "id UInt64, a String DEFAULT 'x', b Decimal(10, 2)";
    const before = yield* read(columns, "id", "FLAT()");
    const compare = (after: typeof before) => {
      const { key, attributes } = takenAway(before, after);
      return [key, ...attributes.keys()];
    };
    // Another default, order, comment or layout with the same key.
    for (const [columns, layout] of [
      ["b Decimal(10,2), id UInt64, a String, c UInt8", "HASHED()"],
      ["id UInt64, a String HIERARCHICAL, b Decimal(10, 2)", "HASHED_ARRAY()"],
      // ClickHouse reads a simple key as UInt64 anyway.
      ["id UInt32, a String, b Decimal(10, 2)", "HASHED()"],
    ] as const)
      expect(compare(yield* read(columns, "id", layout))).toEqual([false]);
    expect(
      compare(yield* read("id UInt64, b Decimal(10, 3)", "id", "FLAT()")),
    ).toEqual([false, "a", "b"]);
    for (const after of [
      yield* read(columns, "id", "COMPLEX_KEY_HASHED()"),
      yield* read(`${columns}, c String`, "(id, c)", "FLAT()"),
      yield* read(
        `${columns}, c Date`,
        "id",
        "RANGE_HASHED()",
        "RANGE(MIN c MAX c)",
      ),
      yield* read(columns, "id", "IP_TRIE()"),
    ])
      expect(compare(after)).toEqual([true]);
    const [days, times] = yield* Effect.forEach(["Date", "DateTime"], (type) =>
      read(
        `id UInt64, c ${type}`,
        "id",
        "RANGE_HASHED()",
        "RANGE(MIN c MAX c)",
      ),
    );
    expect(takenAway(days!, times!).key).toBe(true);
    expect(takenAway(days!, days!).key).toBe(false);
  }),
);
