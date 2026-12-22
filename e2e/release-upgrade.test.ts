import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { artifactsFor, json, manifest, npm } from "../scripts/packages.ts";
import { baseUrl, connect, serverTests } from "./server.ts";
import {
  continueState,
  createTarget,
  dropTarget,
  leaveState,
  runner,
} from "./upgrade/state.ts";

// Installs a clickbox-cli into its own directory, the way a user would.
const install = (dir: string, version: string) => {
  mkdirSync(dir);
  json(join(dir, "package.json"), {
    private: true,
    devDependencies: { "clickbox-cli": version },
  });
  // Cached metadata may not list the newest release.
  npm(dir, "install", "--prefer-online");
  console.log(
    `${version} is ${manifest(join(dir, "node_modules/clickbox-cli")).version}`,
  );
  return runner([join(dir, "node_modules/.bin/clickbox")]);
};

serverTests("Release upgrade", (it) => {
  it.effect("the packed CLI continues from the latest release on npm", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped();
      const client = yield* connect(baseUrl());
      const dir = join(temp, "state");
      yield* fs.makeDirectory(dir);
      const target = yield* Effect.acquireRelease(
        Effect.promise(() => createTarget(client, baseUrl(), dir)),
        (created) => Effect.promise(() => dropTarget(created)),
      );
      yield* Effect.tryPromise({
        try: async () => {
          const published = install(join(temp, "published"), "latest");
          const packed = install(
            join(temp, "packed"),
            artifactsFor(temp)["clickbox-cli"]!,
          );
          await leaveState(published, target, true);
          await continueState(packed, target, true);
        },
        catch: (error) => error as Error,
      });
    }),
  );
});
