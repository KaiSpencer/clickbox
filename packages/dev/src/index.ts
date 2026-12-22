import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect } from "effect";
import { Command, Prompt } from "effect/cli";
import { label, listWithLogin, publish, releaseOrder } from "./stages.ts";

const stages = Command.make("stages", {}, () =>
  Effect.gen(function* () {
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    const releases = yield* listWithLogin(interactive);
    if (!releases.length)
      return yield* Console.log("No staged ClickBox releases.");
    if (!interactive) {
      for (const stage of releases) yield* Console.log(label(stage), stage.id);
      return;
    }
    const choices = yield* Prompt.run(
      Prompt.MultiSelect({
        message:
          "Publish staged releases? ↑/↓ move · Space toggles · Enter reviews",
        theme: { checkboxOn: "Yes", checkboxOff: "No " },
        choices: releases.map((stage) => ({
          title: label(stage),
          description: stage.id,
          value: stage,
        })),
      }),
    );
    if (!choices.length) return yield* Console.log("Nothing selected.");
    const selected = releaseOrder(choices);
    yield* Console.log("Publication order (oldest first per package):");
    for (const stage of selected) yield* Console.log(label(stage), stage.id);
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: "Publish these releases to npm immediately?",
        initial: false,
      }),
    );
    if (confirmed) yield* publish(selected);
  }),
).pipe(
  Command.withDescription("Review and approve staged ClickBox releases on npm"),
);

Command.make("nub run").pipe(
  Command.withSubcommands([stages]),
  Command.run({ version: "0.0.0" }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
