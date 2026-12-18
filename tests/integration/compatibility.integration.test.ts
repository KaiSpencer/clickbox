import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import {
  embeddedAnalysis,
  embeddedRows,
  replayRejection,
} from "../../e2e/compatibility/analysis.ts";

it.live("checks embedded metadata against native SQL contracts", () =>
  embeddedAnalysis.pipe(Effect.provide(NodeServices.layer)),
);
it.live("executes every binding losslessly in chDB", () =>
  embeddedRows.pipe(Effect.provide(NodeServices.layer)),
);

it.live("rejects the complete snapshot before automatic replay", () =>
  replayRejection.pipe(Effect.provide(NodeServices.layer)),
);
