import { Database } from "@clickbox/core";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { checkDictionaryUses } from "./deploy.ts";

type Server = {
  sql?: string;
  db?: string;
  name?: string;
  functions?: Record<string, string>;
  unknown?: { db: string; name: string }[];
  denied?: RegExp;
};
const check = (
  target: string,
  { sql, db = "other", name = "o", functions = {}, ...server }: Server,
) => {
  const rows = (query: string) => {
    if (query.startsWith("CHECK GRANT"))
      return [{ result: server.denied?.test(query) ? 0 : 1 }];
    if (query.includes("system.dictionaries")) return server.unknown ?? [];
    if (query.includes("system.table_functions"))
      return ["merge", "remote", "view", "numbers", "mysql", "url"].map(
        (table) => ({ name: table }),
      );
    if (query.includes("system.functions"))
      return Object.entries(functions).map(([key, body]) => ({
        name: key,
        sql: body,
      }));
    return sql === undefined
      ? []
      : [{ db, local: "app", name, engine: "Dictionary", sql }];
  };
  return checkDictionaryUses(
    new Map([[target, "m/migration.sql"]]),
    new Set([target, "managed"]),
  ).pipe(
    Effect.provide(
      Layer.succeed(Database)({
        rows: (query: string) =>
          server.denied?.test("read") &&
          query.includes("FROM system.dictionaries")
            ? (Effect.fail(new Error("ACCESS_DENIED")) as never)
            : Effect.sync(() => rows(query)),
        command: () => Effect.die("Unexpected write"),
        append: () => Effect.die("Unexpected write"),
      }),
    ),
  );
};
const defined = (source: string, column = "`x` String", name = "other.o") =>
  `CREATE DICTIONARY ${name} (\`id\` UInt64, ${column}) PRIMARY KEY id SOURCE(${source}) LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT())`;
// As the server prints it.
const text = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n");
const query = (value: string) => defined(`CLICKHOUSE(QUERY '${text(value)}')`);
const lk = "CREATE FUNCTION lk AS id -> ";

it.effect.each<readonly [string, string, RegExp, Record<string, string>?]>([
  ["a table without a database", query("SELECT id FROM d"), /contains "d"/],
  ["a table after a new line", query("SELECT id FROM\nd"), /contains "d"/],
  ["another case", query("SELECT id FROM app.D"), /contains "d"/],
  ["a quoted table", query('SELECT id FROM "d"'), /contains "d"/],
  ["dictGet", query("SELECT dictGet('app.d', 'x', id)"), /contains "d"/],
  [
    "text in text",
    query("SELECT * FROM view(SELECT '" + text("a\nd") + "')"),
    /contains "d"/,
  ],
  ["a byte as \\x64", query("SELECT id FROM `\\x64`"), /contains "d"/],
  ["TABLE", defined("CLICKHOUSE(TABLE 'd' DB 'app')"), /contains "d"/],
  ["an address", defined("HTTP(URL 'http://a/?q=%64')"), /contains "d"/],
  [
    "an attribute that has the same word",
    defined("CLICKHOUSE(TABLE 'src')", "`d` String"),
    /contains "d".*can be a column or another object with the same word/,
  ],
  [
    "EXPRESSION",
    defined(
      "CLICKHOUSE(TABLE 'src')",
      "`x` String EXPRESSION dictGet('d', 'x', id)",
    ),
    /contains "d"/,
  ],
  [
    "a hidden address",
    defined("HTTP(URL '[HIDDEN]' FORMAT 'TSV')"),
    /does not show/,
  ],
  [
    "a named collection",
    defined("CLICKHOUSE(NAME nc)"),
    /uses a named collection/,
  ],
  [
    "a named collection of another source",
    defined("MYSQL(NAME nc TABLE 'src')"),
    /uses a named collection/,
  ],
  ["a program", defined("EXECUTABLE(COMMAND 'x' FORMAT 'TSV')"), /EXECUTABLE/],
  [
    "a computed name",
    query("SELECT dictGet(concat('a', 'b'), 'x', id)"),
    /without a plain name/,
  ],
  [
    "a name from a column",
    query("SELECT dictGetOrDefault(name, 'x', id, '')"),
    /without a plain name/,
  ],
  [
    "a name after a comment",
    query("SELECT dictHas/* */(name, id)"),
    /without a plain name/,
  ],
  [
    "a quoted function",
    query("SELECT `dictIsIn`(name, 1, 2)"),
    /without a plain name/,
  ],
  [
    "a computed name after a new line",
    query("SELECT\ndictGet(name, 'x', id)"),
    /without a plain name/,
  ],
  [
    "dictionary() with a computed name",
    query("SELECT * FROM dictionary(concat('a', 'b'))"),
    /without a plain name/,
  ],
  ["merge()", query("SELECT id FROM merge('^.$')"), /table function merge/],
  [
    "remote()",
    query("SELECT id FROM remote('h', concat('a', 'b'))"),
    /table function remote/,
  ],
  [
    "a table function in another case after a comment",
    query("SELECT id FROM MERGE /* */ ('app', '^.$')"),
    /table function merge/,
  ],
  [
    "a quoted table function",
    query("SELECT id FROM `merge`('app', '^.$')"),
    /table function merge/,
  ],
  [
    "an SQL function",
    query("SELECT lk(id)"),
    /names the function lk, which contains "d"/,
    { lk: lk + "dictGet('app.d', 'x', id)" },
  ],
  [
    "an SQL function in another one",
    query("SELECT outer_lk(id)"),
    /names the function outer_lk, which names the function lk, which contains "d"/,
    {
      lk: lk + "dictGet('app.d', 'x', id)",
      outer_lk: "CREATE FUNCTION outer_lk AS id -> lk(id)",
    },
  ],
  [
    "an SQL function with a computed name",
    query("SELECT lk(id)"),
    /function lk, which has a function such as dictGet/,
    { lk: "CREATE FUNCTION lk AS (n, id) -> dictGet(n, 'x', id)" },
  ],
  [
    "an SQL function in a call of one named source",
    query("SELECT id, source(lk(id)) AS x FROM src"),
    /names the function lk/,
    {
      lk: lk + "dictGet('app.d', 'x', id)",
      source: "CREATE FUNCTION source AS v -> v",
    },
  ],
  [
    "the same in an attribute",
    defined("CLICKHOUSE(TABLE 'src')", "`x` String EXPRESSION source(lk(id))"),
    /names the function lk/,
    { lk: lk + "dictGet('app.d', 'x', id)" },
  ],
  [
    "a function that is a program",
    query("SELECT run(id)"),
    /function run, which is a program/,
    { run: "" },
  ],
  [
    "a function with a name that is not plain",
    query("SELECT `my-run`(id)"),
    /function my-run, which is a program/,
    { "my-run": "" },
  ],
  [
    "a definition that Clickbox cannot read",
    "CREATE DICTIONARY other.o (id UInt64) NEW SYNTAX",
    /cannot read/,
  ],
])("a drop stops for a dictionary with %s", ([, sql, reason, functions]) =>
  Effect.gen(function* () {
    const error = String(
      yield* Effect.flip(check("d", { sql, functions: functions ?? {} })),
    );
    expect(error).toMatch(reason);
    expect(error).toContain("Dictionary o in database other may use d");
    expect(error).toContain("create it again afterwards");
    expect(error).toContain("inserts and queries that use it can fail");
  }),
);

it.effect.each([
  "MYSQL(HOST 'h' USER 'u' PASSWORD '%' TABLE 'src' DB 'app')",
  "HTTP(URL 'http://u:%@h/' FORMAT 'TSV')",
])("a drop never shows a password of %s", (source) =>
  Effect.gen(function* () {
    for (const password of [
      "dictGetSecret42",
      "Secret42 dictGet",
      "x-MeRgE(Secret42",
    ]) {
      const sql = defined(source.replace("%", password));
      const error = String(yield* Effect.flip(check("d", { sql })));
      expect(error).toContain("may use d");
      expect(error).not.toMatch(/Secret42|MeRgE/);
    }
  }),
);

it.effect.each<readonly [string, Server]>([
  ["nothing else", {}],
  ["a longer word", { sql: query("SELECT id, d_1, $d, xd FROM src_d") }],
  [
    "the same name in another database",
    {
      sql: defined("CLICKHOUSE(TABLE 'src')", undefined, "other.d"),
      name: "d",
    },
  ],
  [
    "a password",
    {
      sql: defined(
        "MYSQL(HOST 'h' USER 'u' PASSWORD '[HIDDEN]' DB 'a' TABLE 'src')",
      ),
    },
  ],
  [
    "the name of another dictionary",
    { sql: query("SELECT dictGet('app.e', 'x', id) FROM src") },
  ],
  [
    "a column with the name of a table function",
    { sql: query("SELECT url, view FROM src") },
  ],
  [
    "a function that does not use it",
    {
      sql: query("SELECT lk(id)"),
      functions: { lk: lk + "id + 1", run: "" },
    },
  ],
  [
    "one from a migration",
    {
      sql: defined("CLICKHOUSE(TABLE 'src')", "`d` String", "app.managed"),
      db: "app",
      name: "managed",
    },
  ],
])("a drop continues with %s", ([, server]) =>
  Effect.gen(function* () {
    expect(yield* check("d", server)).toBeUndefined();
  }),
);

it.effect.each([
  ["my-dict", "SELECT dictGet('app.my-dict', 'x', id)", /contains "my-dict"/],
  // Where such a name ends is not certain.
  ["my-dict", "SELECT id FROM app.`xmy-dict2`", /contains "my-dict"/],
  ["a.b", "SELECT id FROM app.`a.b`", /contains "a\.b"/],
  ["a'b", "SELECT dictGet('a\\'b', 'x', id)", /contains "a'b"/],
  ["a\\b", "SELECT dictGet('a\\\\b', 'x', id)", /contains "a\\b"/],
  ["é", "SELECT 1", /cannot be searched/],
  ["a\uDCFF", "SELECT 1", /cannot be searched/],
  ["a\nb", "SELECT 1", /cannot be searched/],
] as const)("searches for the name %j", ([name, sql, reason]) =>
  Effect.gen(function* () {
    expect(
      String(yield* Effect.flip(check(name, { sql: query(sql) }))),
    ).toMatch(reason);
  }),
);

it.effect("names a dictionary that the server has without a definition", () =>
  Effect.gen(function* () {
    const error = String(
      yield* Effect.flip(check("d", { unknown: [{ db: "", name: "cfg" }] })),
    );
    expect(error).toContain("Dictionary cfg may use d");
    expect(error).toContain("configuration file");
    expect(error).toContain("inserts and queries that use it can fail");
  }),
);

it.effect.each([
  ["tables", /SHOW TABLES/],
  ["dictionaries", /SHOW DICTIONARIES/],
  ["system.dictionaries", /read|system\.dictionaries/],
] as const)("says what it did not check without access to %s", ([, denied]) =>
  Effect.gen(function* () {
    expect(yield* check("d", { denied })).toContain(
      "did not check whether something that it cannot see uses this dictionary",
    );
  }),
);
it.effect("fails if it cannot read what it may read", () =>
  Effect.gen(function* () {
    expect(
      String(yield* Effect.flip(check("d", { denied: /^read$/ }))),
    ).toContain("ACCESS_DENIED");
  }),
);
