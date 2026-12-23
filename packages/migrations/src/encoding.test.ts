import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { refusal, stray, strayFiles } from "./encoding.ts";
import { load } from "./source.ts";

function project(files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), "clickbox-encoding-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), bytes);
  }
  return root;
}

it("finds the first byte that is not UTF-8", () => {
  const at = (...parts: (string | number[])[]) =>
    stray("a", Buffer.concat(parts.map((part) => Buffer.from(part as string))))
      ?.at;
  for (const text of ["", "SELECT '\uFFFD é 🎲'", "\uFEFFSELECT 1\r\n"])
    expect(at(text)).toBeUndefined();
  expect(at([0xff])).toBe("0xFF at line 1, column 1");
  // Columns count characters.
  const text = "SELECT 1;\r\n\n'é🎲\uFFFD";
  expect(at(text, [0xe9], "' ", [0xff])).toBe("0xE9 at line 3, column 5");
  expect(at("\uFEFFab", [0xe9])).toBe("0xE9 at line 1, column 3");
  expect(at("a\rb\r\n\r", [0xe9])).toBe("0xE9 at line 4, column 1");
  // Cut off by the end or the next line, half of a pair, and too long.
  expect(at("a", [0xe2, 0x82])).toBe("0xE2 at line 1, column 2");
  expect(at("a", [0xe2], "\n", [0xff])).toBe("0xE2 at line 1, column 2");
  expect(at([0xed, 0xa0, 0x80])).toBe("0xED at line 1, column 1");
  expect(at([0xc0, 0x80])).toBe("0xC0 at line 1, column 1");
});

it("names every file from the project, whatever else is wrong", () => {
  const bad = Buffer.of(0xff);
  const root = project({
    "db/20260101000000_a/migration.sql": bad,
    "db/20260102000000_b/001_ok.sql": "SELECT 1",
    "db/20260102000000_b/002_bad.sql": bad,
    // Clickbox reads none of these.
    "db/20260102000000_b/._001_ok.sql": bad,
    "db/.hidden/migration.sql": bad,
    "db/README.md": bad,
    "backfills/a/notes.sql": bad,
    "elsewhere/a.sql": bad,
    "schema/deep/a.sql": bad,
    "backfills/a/verify.sql": bad,
    // The command that reads it says what is wrong here.
    external: "",
  });
  symlinkSync("missing.sql", join(root, "schema/broken.sql"));
  symlinkSync(".", join(root, "db/20260102000000_b/loop.sql"));
  const strays = strayFiles(join(root, "db"));
  expect(strays.map((s) => s.file)).toEqual([
    "db/20260101000000_a/migration.sql",
    "db/20260102000000_b/002_bad.sql",
    "schema/deep/a.sql",
    "backfills/a/verify.sql",
  ]);
  const at = "0xFF at line 1, column 1";
  expect(refusal(strays)?.message).toContain(
    `db/20260101000000_a/migration.sql: The byte ${at} is not UTF-8. The same is wrong in db/20260102000000_b/002_bad.sql (${at}), schema/deep/a.sql (${at}), backfills/a/verify.sql (${at}). Write`,
  );
  expect(refusal([])).toBeUndefined();
  expect(strayFiles(join(root, "none/db"))).toEqual([]);
});

it.effect("the documented command keeps the checksum of 0.8.0", () =>
  Effect.gen(function* () {
    // The digest is what clickbox-cli 0.8.0 recorded when it applied this.
    // Sequences that are cut off give one character for several bytes.
    const bytes = Buffer.from(
      "efbbbf2d2d20636166e90d0a435245415445205441424c452074202869642055496e7436342c207320537472696e672044454641554c542027fffe20e28220f09f8e2120c3a920eda080272920454e47494e45203d204d6572676554726565204f524445522042592069643b0d0a",
      "hex",
    );
    const digest =
      "05313357beaf180be19ea792d4c16c4d5984cccfdbbe0f9cad6af6d470642229";
    const file = "migrations/20260101000000_t/migration.sql";
    const valid = Buffer.from("\uFEFFSELECT 'é\uFFFD🎲'\r\n\n");
    const other = 'it\'s "a b" $c/valid.sql';
    const root = project({ [file]: bytes, [other]: valid });
    const migrations = join(root, "migrations");
    const before = yield* load(migrations);
    expect(before).toMatchObject([{ digest }]);
    const [, script] = /^node -e "(.*?)" "migrations/m.exec(
      readFileSync("docs/migrations.md", "utf8"),
    )!;
    const paths = [file, other].map((name) => join(root, name));
    const { mtimeMs } = statSync(paths[1]!);
    const { status } = spawnSync(process.execPath, ["-e", script!, ...paths]);
    expect(status).toBe(0);
    expect(strayFiles(migrations)).toEqual([]);
    expect(yield* load(migrations)).toEqual(before);
    expect(readFileSync(paths[1]!)).toEqual(valid);
    expect(statSync(paths[1]!).mtimeMs).toBe(mtimeMs);
  }).pipe(Effect.provide(NodeServices.layer)),
);
