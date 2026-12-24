import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { discover, display, NoQueries, project, selects } from "./discovery.ts";

const names = [
  "queries/a.sql",
  "queries/deep/b.sql",
  "queries/skipped/c.sql",
  "queries/[id].sql",
  "fixtures/d.sql",
  "src/e.sql",
  "src/.hidden/f.sql",
  "top.sql",
  "migrations/g.sql",
  "schema/h.sql",
  "node_modules/pkg/i.sql",
];

test("selects by name what it finds on disk", () => {
  const root = mkdtempSync(join(tmpdir(), "clickbox-discovery-"));
  try {
    for (const name of names) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), "SELECT 1\n");
    }
    for (const patterns of [
      undefined,
      {},
      { include: ["queries", "src/**/*.sql"], exclude: ["queries/skipped"] },
      { include: ["./queries/**/*.sql"], exclude: ["./queries/deep/*"] },
      { include: ["**/*"], exclude: ["**/skipped"] },
      { include: ["queries/*"] },
      { include: ["."] },
      { files: ["./top.sql"] },
      { files: ["top.sql"], include: ["fixtures/**/*"] },
      { include: ["none"] },
    ]) {
      const target = {
        root,
        config: undefined,
        migrations: join(root, "migrations"),
        patterns,
        source: undefined,
      } as ReturnType<typeof project>;
      let found: string[] = [];
      try {
        found = discover(target, []).map((file) => display(root, file));
      } catch (error) {
        if (!(error instanceof NoQueries)) throw error;
      }
      expect(
        names.filter(selects(target)).sort(),
        JSON.stringify(patterns),
      ).toEqual(found);
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("says how to add a missing entry", () => {
  const root = mkdtempSync(join(tmpdir(), "clickbox-discovery-"));
  try {
    const file = join(root, "tsconfig.json");
    writeFileSync(file, "{}");
    expect(() => project(root)).toThrow(
      `Expected clickbox-cli in ${file}. To add it, run clickbox init in the directory of that file.`,
    );
    // clickbox init does not edit this one.
    const other = join(root, "tsconfig.app.json");
    writeFileSync(other, "{}");
    expect(() => project(other)).toThrow(
      `Expected clickbox-cli in ${other}. Add { "package": "clickbox-cli", "extensions": [".sql"] } to its contentMappers.`,
    );
  } finally {
    rmSync(root, { recursive: true });
  }
});
