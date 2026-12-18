import { Database } from "@clickbox/core";
import { Migrator } from "@clickbox/migrations";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect } from "effect";

const main = Effect.gen(function* () {
  const [command, action, root = "migrations"] = process.argv.slice(2);
  if (
    command !== "migrate" ||
    !(action === "apply" || action === "plan" || action === "status")
  )
    return yield* Effect.fail(
      "Usage: clickbox migrate plan|status|apply [directory]",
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
NodeRuntime.runMain(
  main.pipe(
    Effect.provide([Migrator.layer, Database.live, NodeServices.layer]),
  ),
);
