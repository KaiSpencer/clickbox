import { Effect, FileSystem } from "effect";
import { apply } from "@clickbox/migrations";
import { migrations, run } from "./fixtures.ts";
import { database, privateJournal, serverTests } from "./server.ts";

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

  it.effect(
    "continues state written by the latest published release",
    () =>
      Effect.gen(function* () {
        const target = {
          url: (yield* database).url,
          adopted: (yield* database).url,
          journal: yield* privateJournal,
        };
        const fs = yield* FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped();
        const result = yield* run([
          "node",
          "release-upgrade.ts",
          temp,
          JSON.stringify(target),
        ]);
        console.log(result?.stdout);
      }),
    180000,
  );
});
