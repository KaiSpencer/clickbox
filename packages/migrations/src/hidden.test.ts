import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import { hidesValue } from "./hidden.ts";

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
