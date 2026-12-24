import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { hidesValue, shownStatement } from "./hidden.ts";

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
