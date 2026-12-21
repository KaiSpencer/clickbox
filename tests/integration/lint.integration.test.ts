import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { capture } from "./process.ts";
it.live(
  "Oxlint separates Effect tooling from the deployed Promise runtime",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = join(import.meta.dirname, "../..");
      const cwd = yield* fs.makeTempDirectoryScoped({
        prefix: "clickbox-lint-",
      });
      yield* fs.copyFile(
        join(root, ".oxlintrc.json"),
        join(cwd, ".oxlintrc.json"),
      );
      const probes = [
        ["clickbox", "import 'effect/Schema'", "no-restricted-imports"],
        ["clickbox", "import '@clickbox/core'", "no-restricted-imports"],
        ["analyzer", "export async function analyze() {}", "no-async-await"],
        [
          "migrations",
          "Effect.runPromise(apply())",
          "no-restricted-properties",
        ],
        ["analyzer", "Effect.tryPromise(load)", "no-restricted-properties"],
        ["mapper", "Effect.runPromise(program)", "no-restricted-properties"],
        ["clickbox", "import 'chdb'", "no-restricted-imports"],
      ] as const;
      for (const [i, [pkg, source]] of probes.entries()) {
        const dir = join(cwd, "packages", pkg, "src");
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(
          join(dir, i + (pkg === "mapper" ? ".test.ts" : ".ts")),
          source,
        );
      }
      const integration = [
        [
          "import { test } from 'vitest'; test('bad', async () => {})",
          "no-async-await",
        ],
        [
          "import { spawnSync } from 'node:child_process'; spawnSync('node')",
          "no-restricted-imports",
        ],
        [
          "import { mkdtempSync } from 'node:fs'; mkdtempSync('fixture')",
          "no-restricted-imports",
        ],
        [
          "import { onTestFinished } from 'vitest'; onTestFinished(() => {})",
          "no-restricted-imports",
        ],
        [
          "import { test, expect } from 'vitest'; test('pure', () => expect(1).toBe(1))",
          null,
        ],
        [
          "import { it } from '@effect/vitest'; import { Effect } from 'effect'; it.live('scoped', () => Effect.void)",
          null,
        ],
      ] as const;
      for (const [i, [source]] of integration.entries()) {
        yield* fs.writeFileString(
          join(cwd, "packages", i + ".integration.test.ts"),
          source,
        );
      }
      const process = yield* capture(
        join(root, "node_modules/.bin/oxlint"),
        ["--format=json", "packages"],
        cwd,
      );
      const { diagnostics } = JSON.parse(process.stdout);
      expect(process.status).toBe(1);
      for (const [i, [, rule]] of integration.entries()) {
        const filename = "packages/" + i + ".integration.test.ts";
        if (rule)
          expect(diagnostics).toContainEqual(
            expect.objectContaining({
              filename,
              code: expect.stringContaining(rule),
            }),
          );
        else
          expect(diagnostics).not.toContainEqual(
            expect.objectContaining({ filename }),
          );
      }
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
    }).pipe(Effect.provide(NodeServices.layer)),
);
