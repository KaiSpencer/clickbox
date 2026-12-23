import { expect, test } from "vitest";
import { notUtf8 } from "./data-file.ts";

const at = (...parts: (string | number[])[]) =>
  /0x(\w+) at line (\d+), column (\d+) .*\\x\1 /
    .exec(
      notUtf8(
        Buffer.concat(parts.map((part) => Buffer.from(part as string))),
      ) ?? "",
    )
    ?.slice(1)
    .join(" ");

test("names the first byte that is not UTF-8", () => {
  for (const text of ["", "SELECT '\uFFFD é 🎲'", "\uFEFFSELECT 1\r\n"])
    expect(at(text)).toBeUndefined();
  expect(at([0xff])).toBe("FF 1 1");
  // Columns count characters.
  expect(at("SELECT 1;\r\n\n'é🎲\uFFFD", [0xe9], "' ", [0xff])).toBe("E9 3 5");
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
