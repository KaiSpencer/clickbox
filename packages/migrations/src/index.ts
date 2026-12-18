import { Database } from "@clickbox/core";
import { validateDeployment } from "./validate.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Event, plan, type Step } from "./plan.ts";
import {
  InvalidMigration,
  projectId,
  load,
  type MigrationSteps,
} from "./source.ts";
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

// An existing installation must be verified, not partly rebuilt before the
// first collision. Only inspect objects still pending after a resumed apply.
const checkBaseline = Effect.fn("Migrator.checkBaseline")(function* (
  pending: MigrationSteps,
) {
  const baseline = pending.filter((step) =>
    /^\d{14}_adopt\/migration\.sql(?:#\d+)?$/.test(step.path),
  );
  if (!baseline.length) return;
  const db = yield* Database;
  const tables = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String })),
  )(
    yield* db.rows(
      "SELECT name FROM system.tables WHERE database = currentDatabase() AND is_temporary = 0",
    ),
  );
  const existing = new Set(tables.map((t) => t.name));
  for (const step of baseline) {
    if (step.kind !== "create" && step.kind !== "view")
      return yield* new InvalidMigration({
        path: step.path,
        reason: "An adoption baseline must contain only object definitions.",
      });
    if (existing.has(step.target))
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          step.target +
          " already exists. Verify this target with clickbox migrate adopt --apply before applying later migrations.",
      });
  }
});

// Replay the exact snapshot that was validated and fingerprinted by the mapper.
export const applySteps = Effect.fn("Migrator.applySteps")(function* (
  steps: MigrationSteps,
  live = false,
) {
  const journal = yield* MigrationJournal;
  const pending = yield* pendingSteps(steps);
  if (live) yield* checkBaseline(pending);
  if (!pending.length) return [];
  yield* journal.prepare;
  return yield* Effect.forEach(pending, (step) => execute(step), {
    concurrency: 1,
  });
});

function makeMigrator(lock: Semaphore.Semaphore) {
  const run = <A, E, R>(
    root: string,
    operation: (
      steps: MigrationSteps,
      views: Map<string, { source: string; destination: string }>,
    ) => Effect.Effect<A, E, R>,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const steps = yield* load(root);
        const views = yield* validateDeployment(steps);
        const id = yield* projectId(root);
        // A missing identity must never route a new-format project to an
        // empty legacy journal and re-submit already acknowledged writes.
        if (
          !id &&
          steps.some(
            (step) =>
              step.path.includes("/migration.sql") || step.path.includes("#"),
          )
        )
          return yield* new InvalidMigration({
            path: ".clickbox.json",
            reason:
              "Missing project ID. Restore the committed .clickbox.json before deploying.",
          });
        return yield* operation(steps, views).pipe(
          Effect.provide(MigrationJournal.clickhouse(id)),
        );
      }),
    );
  return {
    report: (root: string, preview = false) =>
      run(root, (steps, views) =>
        Effect.gen(function* () {
          const pending = yield* pendingSteps(steps);
          if (preview) yield* checkBaseline(pending);
          const applied = steps.length - pending.length;
          return {
            applied,
            pending: pending.length,
            statements: steps.map(({ path, kind, target, sql }, i) => {
              const view = views.get(path);
              return {
                path,
                kind,
                target,
                sql,
                state: i < applied ? "applied" : "pending",
                backfill:
                  view && i >= applied
                    ? {
                        ...view,
                        message:
                          "Existing rows are not processed by this view. Review historical coverage before backfilling.",
                      }
                    : undefined,
              };
            }),
          };
        }),
      ),
    inspect: (root: string) => run(root, pendingSteps),
    apply: (root: string) => run(root, (steps) => applySteps(steps, true)),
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

export { DivergentHistory, UnresolvedAttempt } from "./plan.ts";
