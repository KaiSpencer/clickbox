import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Tracer } from "effect";
import { openProject, engineFor, closeProject } from "../src/project.ts";

layer(NodeServices.layer, { excludeTestServices: true })(
  "migration snapshots",
  (it) => {
    it.effect(
      "validates first, remembers a broken seed, and recovers when fixed",
      () => {
        const calls = new Map<string, number>();
        const tracer = Tracer.make({
          span(options) {
            calls.set(options.name, (calls.get(options.name) ?? 0) + 1);
            return new Tracer.NativeSpan(options);
          },
        });
        return Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped();
          const dir = join(root, "20260101000000_example");
          yield* fs.makeDirectory(dir);
          yield* fs.writeFileString(
            join(dir, "001_table.sql"),
            "CREATE TABLE t (x UInt64) ENGINE=Memory",
          );
          const open = openProject(
            "snapshot",
            join(root, "tsconfig.json"),
            ".",
          );
          const engine = engineFor("snapshot");
          const seed = join(dir, "002_seed.sql");
          yield* Effect.addFinalizer(() => closeProject("snapshot"));
          yield* fs.writeFileString(seed, "INSERT INTO t SELECT 1");
          yield* open;
          for (let i = 0; i < 3; i++) yield* Effect.flip(engine);
          expect(calls.get("Replay.validate")).toBe(1);
          expect(calls.has("chDB.session")).toBe(false);
          yield* fs.writeFileString(seed, "INSERT INTO t (missing) VALUES (1)");
          for (let i = 0; i < 3; i++) {
            yield* open;
            expect(String(yield* Effect.flip(engine))).toContain(
              "002_seed.sql",
            );
          }
          expect(calls.get("chDB.session")).toBe(1);
          expect(calls.get("Migrator.applySteps")).toBe(1);
          yield* fs.writeFileString(seed, "INSERT INTO t (x) VALUES (1)");
          yield* open;
          const healthy = yield* engine;
          yield* open;
          expect(yield* engine).toBe(healthy);
          expect(calls.get("chDB.session")).toBe(2);
          expect(calls.get("Migrator.applySteps")).toBe(2);
        }).pipe(Effect.withTracer(tracer));
      },
    );
  },
);
