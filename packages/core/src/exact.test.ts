import { Schema } from "effect";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { DefinitionName, DefinitionText, hasBytes, sqlFrom } from "./exact.ts";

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
