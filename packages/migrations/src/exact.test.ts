import { expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import { parseExact, sqlFrom } from "./exact.ts";
import { commentOf } from "./facts.ts";

const read = (...parts: readonly (string | readonly number[])[]) =>
  sqlFrom(
    Buffer.concat(parts.map((part) => Buffer.from(part as string))).toString(
      "hex",
    ),
  );

test("writes only the bytes that are not UTF-8 as escapes", () => {
  expect(read("'é 🎲 \uFFFD \uFEFF'")).toBe("'é 🎲 \uFFFD \uFEFF'");
  expect(read("\uFEFF'", [0xff], "é🎲'")).toBe("\uFEFF'\\xFFé🎲'");
  // A backslash that is part of the value is printed as two.
  expect(read("'\\\\", [0xff], "'")).toBe("'\\\\\\xFF'");
  for (const [bytes, text] of [
    // Cut off, also at the end.
    [[0xc3], "\\xC3"],
    [[0xf0, 0x9f, 0x8e], "\\xF0\\x9F\\x8E"],
    [[0xe2, 0x82, 0x41], "\\xE2\\x82A"],
    // A longer form than needed, half of a pair, and a continuation alone.
    [[0xc0, 0x80], "\\xC0\\x80"],
    [[0xed, 0xa0, 0x80], "\\xED\\xA0\\x80"],
    [[0x80], "\\x80"],
  ] as const) {
    expect(read(bytes)).toBe(text);
    expect(read("a", bytes, "é")).toBe("a" + text + "é");
  }
});

it.effect("keeps the bytes apart in the parser's tree", () =>
  Effect.gen(function* () {
    const table = (text: string) =>
      `CREATE TABLE t (id UInt8) ENGINE = Memory COMMENT '${text}'`;
    for (const text of [
      "\\xFF",
      "\\xFE",
      "é\\x80\\\\\\xC3",
      "\\\\xFF",
      "\uFFFD",
    ])
      expect(commentOf(yield* parseExact(table(text)))).toBe(`'${text}'`);
  }),
);
