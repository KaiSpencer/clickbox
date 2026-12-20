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
import { classify } from "./model.ts";
import { validateDeployment } from "./validate.ts";
import { approval } from "./generate.ts";
import { load, projectId, type MigrationSteps } from "./source.ts";
import { MigrationJournal } from "./journal.ts";
import { plan, UnresolvedAttempt } from "./plan.ts";
import * as Result from "effect/Result";

export const tableIdentity = Effect.fn("Migration.tableIdentity")(function* (
  name: string,
) {
  const db = yield* Database;
  const [row] = yield* db.rows(
    "SELECT toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name={name:String}",
    { name },
  );
  if (
    !row ||
    typeof row !== "object" ||
    !("uuid" in row) ||
    typeof row.uuid !== "string" ||
    /^0[-0]+$/.test(row.uuid)
  )
    return yield* fault(name, "Cannot prove table identity.");
  return row.uuid;
});

export const liveDependencies = Effect.fn("Migration.dependencies")(function* (
  pending: MigrationSteps,
) {
  const db = yield* Database;
  const removed = new Set<string>();
  for (const step of pending) {
    if (step.kind === "dropView") removed.add(step.target);
    if (step.kind === "view") removed.delete(step.target);
    if (
      ![
        "renameTable",
        "dropTable",
        "modifyColumn",
        "dropColumn",
        "renameColumn",
      ].includes(step.kind)
    )
      continue;
    const deps = yield* db.rows(
      `SELECT arrayJoin(arrayDistinct(arrayConcat(arrayZip(dependencies_database,dependencies_table),arrayZip(loading_dependent_database,loading_dependent_table)))) AS dep, dep.2 AS dependency, dep.1=currentDatabase() AS local_db FROM system.tables WHERE database=currentDatabase() AND name={name:String}`,
      { name: step.target },
    );
    for (const dep of deps)
      if (
        !dep ||
        typeof dep !== "object" ||
        !("local_db" in dep) ||
        !dep.local_db ||
        !("dependency" in dep) ||
        !removed.has(String(dep.dependency))
      )
        return yield* fault(
          step.path,
          "Live dependency on " +
            step.target +
            ". Review and remove dependent objects first.",
        );
  }
});

export const targetIdentity = Effect.fn("Migration.targetIdentity")(function* (
  expected: readonly { name: string }[],
) {
  const db = yield* Database;
  const identity = yield* db.rows(
    "SELECT serverUUID() AS server, currentDatabase() AS db",
  );
  const objects = yield* db.rows(
    "SELECT name,toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND has(JSONExtract({names:String},'Array(String)'),name) ORDER BY name",
    { names: JSON.stringify(expected.map((t) => t.name)) },
  );
  return { identity, objects };
});

export const preflight = Effect.fn("Migration.preflight")(function* (
  root: string,
  steps: MigrationSteps,
  pending: MigrationSteps,
  project?: string,
) {
  const applied = steps.slice(0, steps.length - pending.length);
  const risky = pending.filter((s) => classify(s).approval);
  if (
    !project &&
    !risky.length &&
    !pending.some((s) => s.kind === "renameColumn")
  )
    return undefined;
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
    if (
      step.kind === "dropView" ||
      step.kind === "dropTable" ||
      step.kind === "renameTable"
    )
      names.delete(step.target);
    if (step.kind === "renameTable") {
      if (names.has(step.to) || unmanaged.has(step.to))
        return yield* fault(
          step.path,
          "Occupied rename destination " + step.to,
        );
      names.add(step.to);
    }
  }
  if (pending.length) yield* reconstruct(steps, undefined, root);
  yield* liveDependencies(pending);
  if (!risky.length) return undefined;
  const target = yield* targetIdentity(expected);
  return approval(project ?? "legacy", pending, hash([target, expected]));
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
  const { rewrites } = yield* validateDeployment(steps);
  if (
    step.kind === "renameTable" &&
    !attempt.endsWith(":" + (yield* tableIdentity(step.to)))
  )
    return yield* fault(path, "Cannot prove rename identity.");
  if (
    step.kind === "modifyColumn" &&
    !attempt.endsWith(":" + (yield* tableIdentity(step.target)))
  )
    return yield* fault(
      path,
      "Cannot prove column change on the original table.",
    );
  if (rewrites.has(path)) {
    const db = yield* Database;
    const proof = yield* db.rows(
      "SELECT 1 FROM system.query_log WHERE query_id={attempt:String} AND type='QueryFinish' AND Settings['mutations_sync']='1' AND current_database=currentDatabase() AND query={sql:String} AND NOT EXISTS (SELECT 1 FROM system.mutations WHERE database=currentDatabase() AND table={table:String} AND (NOT is_done OR latest_fail_reason!='')) LIMIT 1",
      { attempt, sql: step.sql, table: step.target },
    );
    if (!proof.length)
      return yield* fault(
        path,
        "Cannot prove synchronous rewrite completion. Inspect system.query_log and system.mutations before resolving.",
      );
  }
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
