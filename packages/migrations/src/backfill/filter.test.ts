import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { namesIn, parseFilter, readFilter } from "./filter.ts";

const types = new Map([
  ["u8", "UInt8"],
  ["i8", "Int8"],
  ["u64", "UInt64"],
  ["n", "Nullable(Int32)"],
  ["active", "Bool"],
  ["status", "LowCardinality(String)"],
  ["note", "LowCardinality(Nullable(String))"],
  ["kind", "Enum8('new' = 1, 'it\\'s, (' = 2, '\\xFF' = 3, '-1' = 4)"],
  ["day", "Date"],
  ["at", "DateTime('Europe/London')"],
  ["ts", "DateTime"],
  ["price", "Decimal(5, 2)"],
  ["ratio", "Float64"],
  ["from", "String"],
  ["b\uDCFF", "String"],
]);
const read = (filter: string) =>
  Effect.gen(function* () {
    return yield* readFilter(
      yield* parseFilter(filter),
      (name) => "`" + name.replace("\uDCFF", "\\xFF") + "`",
      (reason) => reason,
      types,
    );
  });

it.effect("writes the same filter again", () =>
  Effect.gen(function* () {
    for (const [filter, written] of [
      ["u8 = 255", "`u8` = 255"],
      ["i8 >= -128", "`i8` >= -128"],
      ["u64 != 9007199254740991", "`u64` != 9007199254740991"],
      ["n IS NOT NULL OR n <> 2", "`n` IS NOT NULL OR `n` != 2"],
      ["active AND NOT active", "`active` AND (NOT (`active`))"],
      ["active = true", "`active` = true"],
      ["`from` LIKE 'a%'", "`from` LIKE 'a%'"],
      ["note NOT LIKE '_'", "`note` NOT LIKE '_'"],
      ["status IN ('a')", "`status` IN ('a')"],
      [
        "status NOT IN ('it''s', 'a\\\\\\n')",
        "`status` NOT IN ('it\\'s', 'a\\\\\\n')",
      ],
      ["kind = 'it\\'s, ('", "`kind` = 'it\\'s, ('"],
      ["kind IN ('\\xFF', 'new')", "`kind` IN ('\\xFF', 'new')"],
      ["status = '\\xFF'", "`status` = '\\xFF'"],
      ["`b\\xFF` = 'x'", "`b\\xFF` = 'x'"],
      ["day < '2149-06-06'", "`day` < '2149-06-06'"],
      ["at = '2025-03-30 01:30:00'", "`at` = '2025-03-30 01:30:00'"],
      ["price > -999", "`price` > -999"],
      ["u8 BETWEEN 1 AND 5", "`u8` >= 1 AND `u8` <= 5"],
      ["u8 NOT BETWEEN 1 AND 5", "`u8` < 1 OR `u8` > 5"],
      [
        "(u8 = 1 OR active) AND NOT (status = 'x' AND day BETWEEN '2025-01-01' AND '2025-02-01')",
        "(`u8` = 1 OR `active`) AND (NOT (`status` = 'x' AND (`day` >= '2025-01-01' AND `day` <= '2025-02-01')))",
      ],
    ] as const) {
      const found = yield* read(filter);
      expect(found.sql).toBe(written);
      expect(found.columns.toSorted()).toEqual(
        namesIn(yield* parseFilter(filter)).toSorted(),
      );
    }
  }),
);

it.effect("refuses what can find other rows, with the reason", () =>
  Effect.gen(function* () {
    for (const [filter, reason] of [
      ["ts < now()", /^The filter compares ts, a DateTime without|uses now, /],
      ["day < today()", /uses today, which can give another result each time/],
      ["rand() < 5", /uses rand, which can give another result each time/],
      ["lower(status) = 'a'", /uses lower\. It can only compare columns/],
      ["-u8 = 1", /uses negate/],
      ["status ILIKE 'a'", /uses ilike/],
      ["u8 IN (SELECT 1)", /compares u8 with something else/],
      ["u8 IN tuple(1, 2)", /uses tuple/],
      ["u8 IN [1, 2]", /compares u8, which has type UInt8, with /],
      ["u8 = {p:UInt8}", /compares u8 with something else/],
      ["u8 = i8", /compares u8 with something else/],
      ["u8 = CAST(1 AS UInt8)", /uses CAST/],
      ["1 = u8", /a column on the left/],
      ["1", /must consist of comparisons/],
      ["u8", /uses u8 as a condition, which has type UInt8.*u8 = 1/],
      ["NOT n", /uses n as a condition/],
      ["n = NULL", /with NULL/],
      ["n IN (1)", /IN for n, which is Nullable.*transform_null_in/],
      ["n NOT IN (1)", /NOT IN for n, which is Nullable/],
      ["NOT (note IN ('a'))", /IN for note, which is Nullable/],
      ["u8 = 256", /with 256\. Supported are whole numbers that the type can/],
      ["u8 = -1", /with -1/],
      ["u8 IN (1, 300)", /with 300/],
      ["i8 < -129", /with -129/],
      ["u64 = 9007199254740993", /up to 9007199254740991/],
      ["u8 = 1.5", /with 1\.5/],
      ["u8 = '1'", /with '1'/],
      ["price = 1.5", /with 1\.5/],
      ["price < 1000", /with 1000/],
      ["ratio > 1", /type Float64\. That type is not supported/],
      ["active > false", /uses > for active/],
      ["active = 2", /with 2\. Supported are true, false, 1 and 0/],
      ["kind = 'gone'", /with 'gone'\. Supported are labels of the enum/],
      ["kind = '-1'", /with '-1'\. .* labels of the enum that are not whole/],
      ["kind < 'new'", /uses < for kind/],
      ["day = '2026-02-30'", /with '2026-02-30'/],
      ["day = '2025-1-1'", /with '2025-1-1'/],
      ["day > '2149-06-07'", /with '2149-06-07'/],
      ["day >= '1969-12-31'", /with '1969-12-31'/],
      ["at = '2025-01-01'", /with '2025-01-01'/],
      ["at = '2025-01-01 24:00:00'", /with '2025-01-01 24:00:00'/],
      ["at = '2025-02-29 00:00:00'", /with '2025-02-29 00:00:00'/],
      ["at < '2106-02-07 00:00:00'", /with '2106-02-07 00:00:00'/],
      ["ts > '2025-01-01 00:00:00'", /ts, a DateTime without a time zone/],
      ["e.u8 = 1", /e\.u8, which is not a column/],
      ["gone = 1", /gone, which is not a column/],
      ["equals(u8, 1)", /cannot write this filter in the same way/],
      ["(u8 = 1) AS x", /cannot write this filter in the same way/],
    ] as const)
      expect(yield* Effect.flip(read(filter)), filter).toMatch(reason);
  }),
);
