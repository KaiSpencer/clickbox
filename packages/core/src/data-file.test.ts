import { expect, test } from "vitest";
import { notUtf8, strayByte } from "./data-file.ts";

const at = (...parts: (string | number[])[]) => {
  const found = strayByte(
    Buffer.concat(parts.map((part) => Buffer.from(part as string))),
  );
  return found && `${found.byte} ${found.line} ${found.column}`;
};

test("names the first byte that is not UTF-8", () => {
  for (const text of ["", "SELECT '\uFFFD é 🎲'", "\uFEFFSELECT 1\r\n"])
    expect(at(text)).toBeUndefined();
  expect(at([0xff])).toBe("FF 1 1");
  // Columns count characters.
  expect(at("SELECT 1;\r\n\n'é🎲\uFFFD", [0xe9], "' ", [0xff])).toBe("E9 3 5");
  expect(at("\uFEFFab", [0xe9])).toBe("E9 1 3");
  expect(at("a\rb\r\n\r", [0xe9])).toBe("E9 4 1");
  // Cut off, also at the end, and by the next line.
  expect(at("a", [0xe2, 0x82])).toBe("E2 1 2");
  expect(at("a", [0xe2], "\n", [0xff])).toBe("E2 1 2");
  // Half of a pair, a longer form than needed, and a continuation alone.
  expect(at([0xed, 0xa0, 0x80])).toBe("ED 1 1");
  expect(at([0xc0, 0x80])).toBe("C0 1 1");
  expect(at("\n", [0x80])).toBe("80 2 1");
  // Text as some Windows programs save it.
  expect(at([0xff, 0xfe], "S\0")).toBe("FF 1 1");
});

test("names the other files and how to repair each kind", () => {
  const at = { byte: "E9", line: 2, column: 3 };
  const first = notUtf8([["schema/a.sql", at]]);
  expect(first).toContain("The byte 0xE9 at line 2, column 3 is not UTF-8.");
  expect(first).toContain("Write such a byte as \\xE9 between quotes");
  expect(first).not.toContain("the command");
  const ran = "Only if the file has already run, repair it";
  for (const file of [
    "db/20260101000000_a/001_a.sql",
    "20260101000000_a/001_a.sql",
    "backfills/a/verify.sql",
  ]) {
    expect(notUtf8([[file, at]])).toContain(ran);
    const all = notUtf8([
      ["schema/a.sql", at],
      ["schema/b.sql", { ...at, byte: "FF" }],
      [file, at],
    ]);
    expect(all).toContain(
      `in schema/b.sql (0xFF at line 2, column 3), ${file} (0xE9 at line 2, column 3).`,
    );
    expect(all).toContain(ran);
  }
});
