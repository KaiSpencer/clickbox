import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import {
  bytesOf,
  DefinitionName,
  DefinitionText,
  exactType,
  hasBytes,
  looksLike,
  markedName,
  parseExact,
  sqlFrom,
} from "./exact.ts";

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

test("takes text as it is unless it was selected as bytes", () => {
  const read = Schema.decodeUnknownSync(DefinitionText);
  for (const text of [
    "",
    "'\uFFFD'",
    "'\\\\xFF'",
    "FF",
    "'\u{10FFFF}\uE080'",
  ]) {
    expect(read(text)).toBe(text);
    expect(hasBytes(text)).toBe(false);
  }
  expect(read("\u000027FF27")).toBe("'\\xFF'");
  expect(hasBytes("'\\\\\\xFF'")).toBe(true);
  const name = Schema.decodeUnknownSync(DefinitionName);
  expect(name("\u000061FF")).not.toBe(name("a\\xFF"));
  expect(name("\u000061FF")).not.toBe(name("\u000061FE"));
});

test("matches names as text shows them", () => {
  const name = Schema.decodeUnknownSync(DefinitionName);
  const [ff, fe, two] = ["61FF", "61FE", "61FFFE"].map((hex) =>
    name("\0" + hex),
  );
  expect(markedName("a\\xFF")).toBe(ff);
  expect(markedName("a\\xff")).toBe(ff);
  expect(markedName("a\\\\xFF")).toBe("a\\\\xFF");
  expect(bytesOf("é" + ff!).toString("hex")).toBe("c3a961ff");
  for (const other of [fe!, two!, "a\uFFFD"])
    expect(looksLike(ff!, other)).toBe(true);
  expect(looksLike(ff!, "a")).toBe(false);
  expect(looksLike(ff!, "b\uFFFD")).toBe(false);
});

it.effect("reads the bytes of a character in SQL that a user wrote", () =>
  Effect.gen(function* () {
    const read = (text: string) =>
      Effect.map(parseExact(`SELECT '${text}'`), (ast) => JSON.stringify(ast));
    expect(yield* read("\\xc3\\xa9")).toBe(yield* read("é"));
    expect(yield* read("\\xff")).toBe(yield* read("\\xFF"));
    expect(yield* read("\\xFF\\xC3\\xA9")).toBe(yield* read("\\xFFé"));
  }),
);

test("is how every query reads a definition", () => {
  const packages = resolve(import.meta.dirname, "../..");
  const files = globSync("*/src/**/*.ts", { cwd: packages });
  const uses = files.filter((file) => {
    const code = readFileSync(resolve(packages, file), "utf8");
    // What is left names a column that was not selected with definitionText.
    const rest = code
      .replace(/definitionText\(\s*"[^"]*",?\s*\)|\bis_in_sorting_key\b/g, "")
      .replace(/ AS \w+/g, "");
    expect(rest, file).not.toMatch(
      /\bSELECT\b[^;]*?\b(create_table_query|as_select|engine_full|default_expression|sorting_key|primary_key|partition_key)\b[^;]*?\bFROM system\./,
    );
    return code !== rest && code.includes("definitionText(");
  });
  expect(uses.length).toBeGreaterThan(6);
});

it.effect.each<readonly [string, string, string | undefined]>([
  [
    "LowCardinality(Enum8('\uFFFD' = 1))",
    "Enum8('\\xFF' = 1)",
    "LowCardinality(Enum8('\\xFF' = 1))",
  ],
  [
    "SimpleAggregateFunction(anyLast, Tuple(`\uFFFD` LowCardinality(String)))",
    "Tuple(`\\xFF` String)",
    "SimpleAggregateFunction(anyLast, Tuple(`\\xFF` LowCardinality(String)))",
  ],
  ["Enum8('\uFFFD' = 1)", "Enum8('\\xFF' = 2)", undefined],
  ["Enum8('\uFFFD' = 1)", "Enum8('a' = 1)", undefined],
  ["Enum8('\uFFFD' = 1)", "Enum16('\\xFF' = 1)", undefined],
])("reads %s from the exact text %s as %s", ([shown, exact, expected]) =>
  Effect.gen(function* () {
    const db = {
      rows: () => Effect.succeed([{ type: `Array(Array(${exact}))` }]),
    };
    expect(yield* exactType(db, "SELECT 1", "c", shown)).toBe(expected);
  }),
);
