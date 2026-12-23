import { expect, it } from "@effect/vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { onTestFinished } from "vitest";
import { stray, strays } from "./encoding.ts";

it("finds the first byte that is not UTF-8", () => {
  const at = (...parts: (string | number[])[]) => {
    const found = stray(
      "a",
      Buffer.concat(parts.map((part) => Buffer.from(part as string))),
    );
    return found && [found.message.slice(9, 13), found.line, found.column];
  };
  for (const text of ["", "SELECT '\uFFFD é 🎲'", "\uFEFFSELECT 1\r\n"])
    expect(at(text)).toBeUndefined();
  expect(at([0xff])).toEqual(["0xFF", 1, 1]);
  const text = "SELECT 1;\r\n\n'é🎲\uFFFD";
  expect(at(text, [0xe9], "' ", [0xff])).toEqual(["0xE9", 3, 6]);
  expect(at("\uFEFFab", [0xe9])).toEqual(["0xE9", 1, 3]);
  expect(at("a\rb\r\n\r", [0xe9])).toEqual(["0xE9", 4, 1]);
  // Cut off by the end or the next line, half of a pair, and too long.
  expect(at("a", [0xe2, 0x82])).toEqual(["0xE2", 1, 2]);
  expect(at("a", [0xe2], "\n", [0xff])).toEqual(["0xE2", 1, 2]);
  expect(at([0xed, 0xa0, 0x80])).toEqual(["0xED", 1, 1]);
  expect(at([0xc0, 0x80])).toEqual(["0xC0", 1, 1]);
});

it("finds each file once, whatever else is wrong", () => {
  const root = mkdtempSync(join(tmpdir(), "clickbox-encoding-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "schema/deep"), { recursive: true });
  for (const file of ["schema/a.sql", "schema/deep/b.sql", "ddl", "schema/c"])
    writeFileSync(join(root, file), Buffer.of(0xff));
  writeFileSync(join(root, "schema/ok.sql"), "SELECT 1");
  symlinkSync("missing.sql", join(root, "schema/broken.sql"));
  symlinkSync(".", join(root, "schema/loop"));
  symlinkSync("self.sql", join(root, "schema/self.sql"));
  symlinkSync("../ddl", join(root, "schema/linked.sql"));
  const paths = ["missing", "schema", "schema/a.sql"].map((p) => join(root, p));
  expect(
    strays(paths, (path) => relative(root, path)).map((s) => s.file),
  ).toEqual(["schema/a.sql", "schema/deep/b.sql", "schema/linked.sql"]);
});
