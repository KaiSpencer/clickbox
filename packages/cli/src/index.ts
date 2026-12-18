#!/usr/bin/env node
import { Database } from "@clickbox/core";
import { Migrator } from "@clickbox/migrations";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { platform } from "@clickbox/core/platform";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

const main = Effect.gen(function* () {
  const [command, action, root = "migrations"] = process.argv.slice(2);
  if (
    command !== "migrate" ||
    !(action === "apply" || action === "plan" || action === "status")
  )
    return yield* Effect.fail(
      "Usage: clickbox check [options] [paths...] | clickbox lsp | clickbox migrate plan|status|apply [directory]",
    );
  const runner = yield* Migrator;
  const paths =
    action === "apply"
      ? yield* runner.apply(root)
      : (yield* runner.inspect(root)).map((step) => step.path);
  yield* Console.log(
    paths.length
      ? (action === "apply" ? "Applied" : "Pending") + "\n" + paths.join("\n")
      : "Up to date",
  );
});
if (process.argv[2] === "check") {
  const { check } = await import("./check.ts");
  NodeRuntime.runMain(check(process.argv.slice(3)));
} else if (process.argv[2] === "lsp") {
  const { start } = await import("@clickbox/lsp");
  start();
} else
  NodeRuntime.runMain(
    main.pipe(Effect.provide([Migrator.layer, Database.live, platform])),
  );
