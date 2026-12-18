import { it, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { build, check, run, checkRejections } from "../../e2e/fixtures.ts";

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
    "@clickbox/mapper/register",
    "--input-type=module",
    "-e",
    "import './queries/get_events.sql'",
  ]),
);
