import { replayReason } from "./schema.ts";
import { AnalysisEngine, Database, DatabaseError } from "@clickbox/core";
import { adaptLocal } from "./adapt.ts";
export { adaptLocal };
import { MigrationJournal } from "./journal.ts";
import { validateReplay } from "./validate.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { applySteps, type ExecutionUncertain } from "./index.ts";
import { InvalidMigration, type MigrationSteps } from "./source.ts";

function replayFailure(error: ExecutionUncertain) {
  const reason =
    error.cause instanceof DatabaseError
      ? replayReason(error.cause)
      : undefined;
  return reason
    ? new InvalidMigration({ path: error.path, reason })
    : new Error(error.path + ": Embedded database unavailable");
}

export const localAnalysis = (steps: MigrationSteps, joinUseNulls?: boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      // Validate before acquiring native resources or executing any statements.
      const { local } = yield* adaptLocal(steps);
      yield* validateReplay(local);
      return Layer.effect(AnalysisEngine)(
        Effect.gen(function* () {
          const db = yield* Database;
          yield* applySteps(local).pipe(
            Effect.catchTag("ExecutionUncertain", (error) =>
              Effect.fail(replayFailure(error)),
            ),
          );
          if (joinUseNulls !== undefined)
            yield* db.command("SET join_use_nulls = " + Number(joinUseNulls));
          yield* db.command("SET readonly = 1");
          return { rows: db.rows };
        }),
      ).pipe(Layer.provide([Database.chdb, MigrationJournal.memory]));
    }),
  );
