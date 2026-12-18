import { spawnSync } from "node:child_process";
import { test, expect } from "vitest";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Oxlint separates Effect tooling from the deployed Promise runtime", () => {
  const root = join(import.meta.dirname, "../..");
  const cwd = mkdtempSync(join(tmpdir(), "clickbox-lint-"));
  try {
    copyFileSync(join(root, ".oxlintrc.json"), join(cwd, ".oxlintrc.json"));
    const probes = [
      ["clickbox", "import 'effect/Schema'", "no-restricted-imports"],
      ["clickbox", "import '@clickbox/core'", "no-restricted-imports"],
      ["analyzer", "export async function analyze() {}", "no-async-await"],
      ["migrations", "Effect.runPromise(apply())", "no-restricted-properties"],
      ["analyzer", "Effect.tryPromise(load)", "no-restricted-properties"],
      ["mapper", "Effect.runPromise(program)", "no-restricted-properties"],
      ["clickbox", "import 'chdb'", "no-restricted-imports"],
    ] as const;
    for (const [i, [pkg, source]] of probes.entries()) {
      const dir = join(cwd, "packages", pkg, "src");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, i + (pkg === "mapper" ? ".test.ts" : ".ts")),
        source,
      );
    }
    const process = spawnSync(
      join(root, "node_modules/.bin/oxlint"),
      ["--format=json", "packages"],
      { cwd },
    );
    const { diagnostics } = JSON.parse(process.stdout.toString());
    expect(process.status).toBe(1);
    for (const [i, [pkg, , rule]] of probes.entries()) {
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          filename:
            "packages/" +
            pkg +
            "/src/" +
            i +
            (pkg === "mapper" ? ".test.ts" : ".ts"),
          code: expect.stringContaining(rule),
        }),
      );
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
