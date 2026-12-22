import { Effect, FileSystem } from "effect";
import { expect } from "@effect/vitest";
import { apply } from "@clickbox/migrations";
import { migrations, run } from "./fixtures.ts";
import { database, privateJournal, serverTests } from "./server.ts";
import releases from "./releases.json" with { type: "json" };

serverTests("Packed consumers", (it) => {
  it.effect(
    "verifies isolated packed consumers and production deployment",
    () =>
      Effect.gen(function* () {
        const { url, db } = yield* database;
        yield* apply(migrations).pipe(Effect.provide(db));
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped();
        const result = yield* run(["node", "installed.ts", temp], url);
        console.log(result?.stdout);
      }),
    180000,
  );

  it.effect("releases.json lists every release before the newest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const changelog = yield* fs.readFileString(
        new URL("../packages/cli/CHANGELOG.md", import.meta.url).pathname,
      );
      const versions = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)$/gm)].map(
        ([, version]) => version!,
      );
      expect(versions).not.toEqual([]);
      // The newest one may still be waiting for approval on npm.
      expect(releases).toEqual(expect.arrayContaining(versions.slice(1)));
    }),
  );

  it.effect(
    "continues state written by published releases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped();
        yield* run(["node", "release-upgrade.ts", temp]);
        yield* Effect.forEach(
          releases,
          (version) =>
            Effect.gen(function* () {
              const target = {
                version,
                url: (yield* database).url,
                adopted: (yield* database).url,
                journal: yield* privateJournal,
              };
              const result = yield* run([
                "node",
                "release-upgrade.ts",
                temp,
                JSON.stringify(target),
              ]);
              console.log(result?.stdout);
            }),
          { concurrency: 3 },
        );
      }),
    180000,
  );
});
