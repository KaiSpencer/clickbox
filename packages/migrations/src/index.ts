import { Database } from "@clickbox/core";
import { validateReplay } from "./validate.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Event, plan, type Step } from "./plan.ts";
import { load, type MigrationSteps } from "./source.ts";
import { MigrationJournal } from "./journal.ts";

export class ExecutionUncertain extends Schema.TaggedError<ExecutionUncertain>()(
  "ExecutionUncertain",
  {
    path: Schema.String,
    attempt: Schema.String,
    cause: Schema.Unknown,
  },
) {}

const execute = Effect.fn("Migrator.execute")(function* (step: Step) {
  const db = yield* Database;
  const journal = yield* MigrationJournal;
  const attempt = crypto.randomUUID();
  const record = (phase: Event["phase"]) =>
    journal.append({
      path: step.path,
      digest: step.digest,
      attempt,
      phase,
    });
  yield* record("started");
  // A durable started event blocks replay after interruption on the server.
  yield* db.command(step.sql, attempt).pipe(
    Effect.tapError(() => record("unknown").pipe(Effect.ignore)),
    Effect.andThen(record("succeeded")),
    Effect.mapError(
      (cause) => new ExecutionUncertain({ path: step.path, attempt, cause }),
    ),
  );
  return step.path;
});

const pendingSteps = Effect.fn("Migrator.plan")(function* (
  steps: MigrationSteps,
) {
  const journal = yield* MigrationJournal;
  return yield* Effect.fromResult(plan(steps, yield* journal.read));
});

// Replay the exact snapshot that was validated and fingerprinted by the mapper.
export const applySteps = Effect.fn("Migrator.applySteps")(function* (
  steps: MigrationSteps,
) {
  const journal = yield* MigrationJournal;
  const pending = yield* pendingSteps(steps);
  if (!pending.length) return [];
  yield* journal.prepare;
  return yield* Effect.forEach(pending, (step) => execute(step), {
    concurrency: 1,
  });
});

function makeMigrator(lock: Semaphore.Semaphore) {
  const run = <A, E, R>(
    root: string,
    operation: (steps: MigrationSteps) => Effect.Effect<A, E, R>,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const steps = yield* load(root);
        yield* validateReplay(steps);
        return yield* operation(steps);
      }).pipe(Effect.provide(MigrationJournal.clickhouse)),
    );
  return {
    inspect: (root: string) => run(root, pendingSteps),
    apply: (root: string) => run(root, applySteps),
  };
}
export class Migrator extends Context.Service<
  Migrator,
  ReturnType<typeof makeMigrator>
>()("@clickbox/Migrator") {
  static layer = Layer.effect(Migrator)(
    Effect.map(Semaphore.make(1), makeMigrator),
  );
}
export const apply = (root: string) =>
  Effect.flatMap(Migrator, (m) => m.apply(root));
export const inspect = (root: string) =>
  Effect.flatMap(Migrator, (m) => m.inspect(root));
