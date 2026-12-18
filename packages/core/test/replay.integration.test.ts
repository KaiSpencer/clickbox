import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Layer } from "effect";
import { Database } from "../src/index.ts";
import { verifyReplay } from "../../../e2e/fixtures.ts";

layer(Layer.merge(Database.chdb, NodeServices.layer), {
  buildPerTest: true,
  excludeTestServices: true,
})("chDB migrations", (it) => {
  it.effect(
    "replays the original MergeTree and seed migrations exactly once",
    () => verifyReplay,
  );
});
