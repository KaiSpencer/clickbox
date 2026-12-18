import { Migrator } from "../../migrations/src/index.ts";
import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { Database } from "../src/index.ts";
import { verifyReplay } from "../../../e2e/fixtures.ts";

layer(Layer.mergeAll(Migrator.layer, Database.chdb, NodeServices.layer), {
  buildPerTest: true,
  excludeTestServices: true,
})("chDB migrations", (it) => {
  it.effect(
    "replays the original MergeTree and seed migrations exactly once",
    () => verifyReplay,
  );
});

layer(Database.chdb, { excludeTestServices: true })(
  "native diagnostics",
  (it) => {
    it.effect("classifies pinned chDB errors without exposing SQL", () =>
      Effect.gen(function* () {
        const db = yield* Database;
        for (const [sql, reason] of [
          ["SELECT * FROM private_missing", "UNKNOWN_TABLE"],
          ["SELECT private_missing", "UNKNOWN_IDENTIFIER"],
        ] as const) {
          const failure = yield* Effect.flip(db.rows(sql));
          expect(failure.reason).toBe(reason);
        }
      }),
    );
  },
);
