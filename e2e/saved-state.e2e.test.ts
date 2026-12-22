import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { cli } from "./fixtures.ts";
import { baseUrl, connect, serverTests } from "./server.ts";
import {
  continueState,
  createTarget,
  dropTarget,
  format,
  leaveState,
  loadState,
  runner,
  saveState,
  type Saved,
} from "./upgrade/state.ts";

const directory = join(import.meta.dirname, "upgrade/saved");
const examples = readdirSync(directory)
  .sort()
  .map((file) => ({
    file,
    saved: JSON.parse(readFileSync(join(directory, file), "utf8")) as Saved,
  }));
const current = runner(["node", cli]);

const target = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const client = yield* connect(baseUrl());
  return yield* Effect.acquireRelease(
    Effect.promise(() => createTarget(client, baseUrl(), dir)),
    (created) => Effect.promise(() => dropTarget(created)),
  );
});

serverTests("Saved state", (it) => {
  for (const { file, saved } of examples)
    it.effect(`continues ${file}, written by ${saved.writtenBy}`, () =>
      Effect.gen(function* () {
        const loaded = yield* target;
        yield* Effect.tryPromise({
          try: async () => {
            await loadState(loaded, saved);
            await continueState(current, loaded, saved.ranged);
          },
          catch: (error) => error as Error,
        });
      }),
    );

  it.effect("the newest example has the format that Clickbox writes now", () =>
    Effect.gen(function* () {
      const written = yield* target;
      const saved = yield* Effect.tryPromise({
        try: async () => {
          await leaveState(current, written, true);
          return saveState(written, "this build", true);
        },
        catch: (error) => error as Error,
      });
      const { file, saved: newest } = examples.at(-1)!;
      expect(
        format(saved),
        `Clickbox no longer writes the format in ${file}. If you meant to change it, save another example: see "Saved state" in docs/contributing/testing.md.`,
      ).toEqual(format(newest));
    }),
  );
});
