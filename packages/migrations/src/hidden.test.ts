import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { hidesValue, shownStatement, withoutKeys } from "./hidden.ts";

it.effect("finds a hidden value in any literal, whole or in part", () =>
  Effect.gen(function* () {
    for (const sql of [
      "SELECT HMAC('sha256', s, '[HIDDEN]') FROM t",
      "SELECT encrypt('aes-128-ecb', '[HIDDEN]')",
      "CREATE TABLE t (a String) ENGINE = URL('http://[HIDDEN]@h/x', 'CSV')",
      "SELECT * FROM s3('http://h/x?X-Amz-Signature=[HIDDEN]', 'CSV')",
      "SELECT $key$[HIDDEN]$key$",
      // Nobody can tell this one from a hidden value.
      "CREATE TABLE t (a String COMMENT '[HIDDEN]') ENGINE = Memory",
      // Not SQL, so it cannot rule one out.
      "SELECT '[HIDDEN]",
    ])
      expect([sql, yield* hidesValue(sql)]).toEqual([sql, true]);
    for (const sql of [
      "SELECT HMAC('sha256', s, 'key') FROM t",
      "SELECT 1 -- was '[HIDDEN]' before",
      "/* [HIDDEN] */ SELECT 1",
      "SELECT [HIDDEN] FROM t",
      'SELECT `[HIDDEN]`, "[HIDDEN]" FROM t',
    ])
      expect([sql, yield* hidesValue(sql)]).toEqual([sql, false]);
  }),
);

it.effect("prints a statement without what can hold a key", () =>
  Effect.gen(function* () {
    for (const [sql, shown] of [
      [
        " ALTER TABLE t ADD COLUMN c String;",
        "ALTER TABLE t ADD COLUMN c String;",
      ],
      ["-- a key\nCREATE TABLE t\n(a Int8)", "CREATE TABLE t …"],
      [
        "ALTER TABLE t /* a key */ ADD COLUMN `é` String DEFAULT HMAC('md5', s, 'a key')",
        "ALTER TABLE t ADD COLUMN `é` String DEFAULT HMAC('…', s, '…')",
      ],
      ["SELECT 'a\nkey', $k$a key$k$, x'6b6579'", "SELECT '…', '…', '…'"],
      [
        "SELECT sipHash64Keyed((toUInt64(987), 0x3DB, -98.7e1), s) FROM t2",
        "SELECT sipHash64Keyed((toUInt64(…), …, -…), s) FROM t2",
      ],
      ["SELECT 'a key", "SELECT '…'"],
    ] as const)
      expect(yield* shownStatement(sql)).toBe(shown);
  }),
);

it.effect("hides a numeric key where the server hides it", () =>
  Effect.gen(function* () {
    const key = "(toUInt64(1), tuple([2, 3], (4))[1])";
    for (const name of [
      "sipHash64Keyed",
      "sipHash128Keyed",
      "sipHash128ReferenceKeyed",
    ]) {
      const sql = (k: string) =>
        `SELECT 'é', ${name}(${k}, s, ${name}(${k})), HMAC('md5', s, '[HIDDEN]') FROM t`;
      const live = sql("'[HIDDEN]'");
      expect(yield* withoutKeys(sql(key), live)).toBe(live);
    }
    // Only the first argument of such a function. Everything else still differs.
    const declared = "SELECT sipHash64Keyed((1, 2), s), HMAC('md5', s, 'key')";
    for (const live of [
      "SELECT sipHash64Keyed('[HIDDEN]', id), HMAC('md5', s, 'key')",
      "SELECT sipHash64Keyed('[HIDDEN]', '[HIDDEN]'), HMAC('md5', s, 'key')",
      "SELECT sipHash64Keyed('[HIDDEN]', s), HMAC('md5', s, '[HIDDEN]')",
      "SELECT sipHash128Keyed('[HIDDEN]', s), HMAC('md5', s, 'key')",
    ])
      expect(yield* withoutKeys(declared, live)).toBe(
        "SELECT sipHash64Keyed('[HIDDEN]', s), HMAC('md5', s, 'key')",
      );
    // One that the server shows, another number of calls, another function.
    for (const [declared, live] of [
      [
        "SELECT sipHash64Keyed((1, 2), sipHash64Keyed((1, 2), s))",
        "SELECT sipHash64Keyed((5, 6), sipHash64Keyed((1, 2), s))",
      ],
      ["SELECT sipHash64Keyed((1, 2), s), 1", "SELECT 1"],
      [
        "SELECT sipHash64Keyed((1, 2), s)",
        "SELECT sipHash64Keyed('[HIDDEN]', s), sipHash64Keyed('[HIDDEN]', s)",
      ],
      ["SELECT HMAC('md5', s, 'key')", "SELECT HMAC('md5', s, '[HIDDEN]')"],
    ] as const)
      expect(yield* withoutKeys(declared, live)).toBe(declared);
  }),
);

it.effect("matches hidden keys by column and clause", () =>
  Effect.gen(function* () {
    const hash = (key: string, of = "s") => `sipHash64Keyed(${key}, ${of})`;
    const sql = (key: string, more = "", name = "`h`") =>
      `CREATE TABLE d.t (\`id\` UInt64, ${more}${name} UInt64 DEFAULT ${hash(key)} TTL toDate(${hash(key)}), \`s\` Tuple(a String, b String), INDEX i ${hash(key)} TYPE minmax) ENGINE = MergeTree PARTITION BY ${hash(key)} ORDER BY (id, ${hash(key)}) TTL toDate(id) + 1 WHERE ${hash(key)} > 2 SETTINGS a = 1`;
    const [key, hidden] = ["(1, 2)", "'[HIDDEN]'"];
    const added = "`x` UInt64 DEFAULT " + hash(key) + ", ";
    // A new column shifts nothing, wherever it comes, and keeps its key.
    expect(yield* withoutKeys(sql(key, added), sql(hidden))).toBe(
      sql(hidden, added),
    );
    // Whatever the table, the columns and the projections are called.
    const names = (key: string, more = "") =>
      `CREATE TABLE ENGINE (\`TTL\` UInt64 DEFAULT ${hash(key)}, ${more}sipHash64Keyed UInt64 TTL toDate(${hash(key)}), PROJECTION sipHash128Keyed (SELECT ${hash(key)} ORDER BY id)) ENGINE = MergeTree ORDER BY id`;
    for (const table of ["ENGINE", "sipHash64Keyed", "TTL"]) {
      const named = (sql: string) =>
        sql.replace("TABLE ENGINE", "TABLE " + table);
      expect(
        yield* withoutKeys(named(names(key, added)), named(names(hidden))),
      ).toBe(named(names(hidden, added)));
    }
    const dictionary = (key: string) =>
      `CREATE DICTIONARY sipHash64Keyed (\`id\` UInt64, \`h\` UInt64 EXPRESSION ${hash(key)}) PRIMARY KEY id`;
    expect(yield* withoutKeys(dictionary(key), dictionary(hidden))).toBe(
      dictionary(hidden),
    );
    // Nor does one that only the server has.
    expect(
      yield* withoutKeys(sql(key), sql(hidden, added.replace(key, hidden))),
    ).toBe(sql(hidden));
    // Only the clause with another number of calls keeps its keys.
    const ttl = ` AND ${hash(key)} > 3 SETTINGS`;
    expect(
      yield* withoutKeys(sql(key).replace(" SETTINGS", ttl), sql(hidden)),
    ).toBe(
      sql(hidden)
        .replace(`WHERE ${hash(hidden)}`, `WHERE ${hash(key)}`)
        .replace(" SETTINGS", ttl),
    );
    expect(
      yield* withoutKeys(sql(key, "", "`n`"), sql(hidden), (column) =>
        column === "n" ? "h" : column,
      ),
    ).toBe(sql(hidden, "", "`n`"));
  }),
);
