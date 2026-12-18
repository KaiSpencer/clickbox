import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import {
  drift,
  fault,
  hash,
  inspectSchema,
  reconstruct,
  differences,
} from "./schema.ts";
import { approval } from "./generate.ts";
import { load, projectId, type MigrationSteps } from "./source.ts";
import { MigrationJournal } from "./journal.ts";
import { plan, UnresolvedAttempt } from "./plan.ts";
import * as Result from "effect/Result";

export const preflight = Effect.fn("Migration.preflight")(function* (
  root: string,
  steps: MigrationSteps,
  pending: MigrationSteps,
  project?: string,
) {
  const applied = steps.slice(0, steps.length - pending.length);
  const risky = pending.filter(
    (s) => s.kind === "dropColumn" || s.kind === "dropView",
  );
  if (!project && !risky.length) return undefined;
  const { changes, expected } = yield* drift(applied, root);
  if (changes.length)
    return yield* fault(
      changes.map((c) => c.name).join(", "),
      "Managed schema drift. Run clickbox schema diff before deploying.",
    );
  const names = new Set(expected.map((o) => o.name));
  // Compare ownership against the initial live snapshot. A pending DROP VIEW
  // removes the name from the simulated state before its replacement CREATE.
  const unmanaged = new Set(
    (yield* inspectSchema())
      .map((t) => t.name)
      .filter((name) => !names.has(name)),
  );
  for (const step of pending) {
    if (step.kind === "create" || step.kind === "view") {
      if (unmanaged.has(step.target))
        return yield* fault(
          step.path,
          "Existing unmanaged object " +
            step.target +
            ". Review ownership before applying.",
        );
      names.add(step.target);
    } else if (!names.has(step.target))
      return yield* fault(
        step.path,
        "Refusing to modify unmanaged object " + step.target,
      );
    if (step.kind === "dropView") names.delete(step.target);
  }
  if (pending.length) yield* reconstruct(steps, undefined, root);
  if (!risky.length) return undefined;
  const db = yield* Database;
  const identity = yield* db.rows(
    "SELECT serverUUID() AS server, currentDatabase() AS db",
  );
  return approval(project ?? "legacy", pending, hash([identity, expected]));
});

export const compareLive = Effect.fn("Schema.compareLive")(function* (
  root: string,
) {
  const steps = yield* load(root);
  const id = yield* projectId(root);
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const pending = yield* Effect.fromResult(plan(steps, yield* journal.read));
  return yield* drift(steps.slice(0, steps.length - pending.length), root);
});

// Reconcile only a provable schema transition. A matching schema cannot
// establish that an INSERT landed, so those attempts stay blocked.
export const resolveAttempt = Effect.fn("Migration.resolve")(function* (
  root: string,
  attempt: string,
) {
  const steps = yield* load(root);
  const id = yield* projectId(root);
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const events = yield* journal.read;
  const result = plan(steps, events);
  if (
    !Result.isFailure(result) ||
    !(result.failure instanceof UnresolvedAttempt) ||
    result.failure.attempt !== attempt
  )
    return yield* fault(attempt, "Expected the exact unresolved attempt ID.");
  const path = result.failure.path;
  const index = steps.findIndex((s) => s.path === path);
  const step = steps[index]!;
  if (step.kind === "insert")
    return yield* fault(
      path,
      "Cannot prove INSERT delivery from schema. Inspect data manually.",
    );
  const resolved = {
    phase: "verified",
    attempt,
    path,
    digest: step.digest,
  } as const;
  yield* Effect.fromResult(plan(steps, [...events, resolved]));
  const before = yield* reconstruct(steps.slice(0, index), undefined, root);
  const after = yield* reconstruct(steps.slice(0, index + 1), undefined, root);
  const names = new Set([...before, ...after].map((t) => t.name));
  if (
    !differences(before, after).length ||
    differences(after, yield* inspectSchema(names)).length
  )
    return yield* fault(
      path,
      "Cannot prove the intended change is present. No history was recorded.",
    );
  yield* journal.append(resolved);
  return { path, attempt };
});
