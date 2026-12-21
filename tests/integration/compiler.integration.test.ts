import { capture } from "./process.ts";
import { it, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { build, check, run, checkRejections } from "../../e2e/fixtures.ts";
import { join, resolve } from "node:path";
import { contracts } from "./native-contracts.ts";
import { ddl, cases } from "../../e2e/native/corpus.ts";

it.live("compiles exact and negative consumer types without a server", () =>
  run(check),
);
it.live("rejects invalid SQL at the fixture source", () => checkRejections());
it.live("Rolldown builds an isolated Promise bundle without credentials", () =>
  Effect.gen(function* () {
    const path = yield* build;
    const fs = yield* FileSystem.FileSystem;
    expect(yield* fs.exists(path)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("Node loads SQL without resolving Effect", () =>
  run([
    "node",
    "--import",
    "./without-effect.ts",
    "--import",
    "clickbox-cli/register",
    "--input-type=module",
    "-e",
    "import './queries/get_events.sql'",
  ]),
);

it.live(
  "compiles native imports against a standalone schema and shares join settings with the loader",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({
        directory: resolve("e2e"),
        prefix: ".native-",
      });
      const env = {
        CLICKBOX_URL: "",
        CLICKBOX_SCHEMA: "schema.sql",
        CLICKBOX_JOIN_USE_NULLS: "1",
        CLICKBOX_SAMPLES: '{"col":"id"}',
      };
      const write = (file: string, content: string) =>
        fs.writeFileString(join(cwd, file), content);
      yield* write("schema.sql", ddl.join(";\n"));
      yield* write(
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            module: "Preserve",
            target: "ESNext",
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            skipLibCheck: true,
            types: ["node"],
          },
          contentMappers: [{ package: "clickbox-cli", extensions: [".sql"] }],
          include: ["app.ts", "*.query.sql"],
        }),
      );
      for (const { name, sql } of cases) yield* write(name + ".query.sql", sql);
      yield* write("app.ts", contracts(cases));
      for (const [file, ...args] of [
        check,
        [
          process.execPath,
          resolve("packages/cli/dist/index.js"),
          "check",
          "--offline",
          ".",
        ],
        [
          process.execPath,
          "--import",
          "clickbox-cli/register",
          "--input-type=module",
          "-e",
          `import assert from 'node:assert/strict';
        for (const [name,inputs] of ${JSON.stringify(cases.map(({ name, inputs }) => [name, inputs]))}) {
          const {default:q}=await import('./'+name+'.query.sql');
          assert.equal(q.joinUseNulls,true,name);
          assert.deepEqual(q.params,inputs,name);
          assert.equal(typeof q.stream,'function',name);
        }`,
        ],
      ] as const) {
        const result = yield* capture(file, args, cwd, env).pipe(
          Effect.timeout("12 seconds"),
        );
        expect(result.status, result.stdout + result.stderr).toBe(0);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
