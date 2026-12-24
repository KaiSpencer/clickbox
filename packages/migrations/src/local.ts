import { replayBatches } from "./replay.ts";
import { resolve } from "node:path";
import { definitions, desiredDirectory, replayReason } from "./schema.ts";
import {
  restrictAnalysis,
  AnalysisEngine,
  Database,
  DatabaseError,
} from "@clickbox/core";
import { adaptLocal } from "./adapt.ts";
export { adaptLocal };
import { MigrationJournal } from "./journal.ts";
import { validateReplay } from "./validate.ts";
import { definedViews } from "./definition.ts";
import {
  checkExchange,
  checkNewQuery,
  checkOrdinaryViews,
  checkViewWrites,
  recordSources,
  type SourceColumns,
  uncertainQueries,
  viewChecks,
} from "./view-writes.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { applySteps, type ExecutionUncertain } from "./index.ts";
import {
  adoptedOnly,
  InvalidMigration,
  type MigrationSteps,
} from "./source.ts";
import { creates } from "./objects.ts";

function replayFailure(error: ExecutionUncertain) {
  const reason =
    error.cause instanceof DatabaseError
      ? replayReason(error.cause)
      : undefined;
  return reason
    ? new InvalidMigration({ path: error.path, reason })
    : new Error(error.path + ": Embedded database unavailable");
}

export const localAnalysis = (
  steps: MigrationSteps,
  joinUseNulls?: boolean,
  checkViews = false,
  // Whether some of these steps describe external tables.
  external = false,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      // Validate before acquiring native resources or executing any statements.
      const { local } = yield* adaptLocal(steps);
      const edges = yield* validateReplay(local);
      if (checkViews && edges.unmet) return yield* edges.unmet;
      const defined = yield* definedViews(local);
      return Layer.effect(AnalysisEngine)(
        Effect.gen(function* () {
          const db = yield* Database;
          const frozen = viewChecks(local, checkViews ? local : []);
          const batches = replayBatches(local, frozen);
          const checked = new Set(
            checkViews
              ? uncertainQueries(local, external).map((s) => s.path)
              : [],
          );
          const sources: SourceColumns = new Map();
          let applied = 0;
          const applyUntil = (end: number) =>
            Effect.suspend(() => {
              const next = batches.slice(applied, end);
              applied = end;
              return applySteps(next);
            }).pipe(
              Effect.catchTag("ExecutionUncertain", (error) =>
                Effect.fail(replayFailure(error)),
              ),
            );
          for (const [i, step] of batches.entries()) {
            const { kind, path } = step;
            if (kind === "view" && step.refresh) {
              // Views must not run on their schedule here. This stops only
              // existing ones.
              yield* applyUntil(i + 1);
              yield* db.command("SYSTEM STOP VIEWS");
            }
            if (kind === "exchangeTables" && checked.has(path)) {
              yield* applyUntil(i);
              yield* checkExchange(
                step,
                defined.slice(
                  0,
                  defined.findIndex((s) => s.path === path),
                ),
                edges,
                applyUntil(i + 1),
              );
            }
            if (kind === "modifyQuery" && checked.has(path)) {
              yield* applyUntil(i);
              yield* checkNewQuery(
                defined.find((s) => s.path === path),
                edges,
                applyUntil(i + 1),
              );
            }
            if (checkViews && kind === "ordinaryView") {
              yield* applyUntil(i + 1);
              yield* recordSources(step, edges, sources);
            }
            if (frozen.has(path)) {
              yield* applyUntil(i + 1);
              yield* checkOrdinaryViews(local, path, edges, sources);
            }
          }
          yield* applyUntil(batches.length);
          if (checkViews) yield* checkViewWrites(local, edges);
          return yield* restrictAnalysis(db, joinUseNulls);
        }),
      ).pipe(Layer.provide([Database.chdb, MigrationJournal.memory]));
    }),
  );

export { validateReplay };
const missing = (path: string, name: string) =>
  new InvalidMigration({ path, reason: "Missing view dependency " + name });
// Share discovery with generation without invoking its DDL planner.
export const desiredSteps = Effect.fn("Replay.desired")(function* (
  root: string,
  external: MigrationSteps,
) {
  const directory = yield* desiredDirectory(root);
  const managed = yield* definitions(directory).pipe(
    Effect.mapError((e) =>
      e instanceof InvalidMigration
        ? new InvalidMigration({
            path: resolve(directory, e.path),
            reason: e.reason,
          })
        : e,
    ),
  );
  const names = new Set(external.map((s) => s.target));
  const known = new Set([
    ...names,
    ...managed.filter((s) => s.kind === "create").map((s) => s.target),
  ]);
  const steps = managed.map((s) => ({ ...s, path: "../schema/" + s.path }));
  yield* adoptedOnly(root, steps);
  for (const step of steps) {
    if (
      names.has(step.target) ||
      (step.kind === "view" && names.has(step.destination))
    )
      return yield* new InvalidMigration({
        path: step.path,
        reason: "Cannot write to an external table.",
      });
    if (step.kind === "view" && !known.has(step.destination))
      return yield* missing(step.path, step.destination);
  }
  // A view that replaces its table, or that waits for another view, is only
  // valid beside them.
  const all = [...external, ...steps];
  const views = yield* validateReplay((yield* adaptLocal(all)).local);
  for (const step of steps) {
    if (!creates(step, "materialized view")) continue;
    for (const source of views.get(step.path)!.sources)
      if (!known.has(source)) return yield* missing(step.path, source);
  }
  return all;
});

export {
  checkOwnership,
  earlyLookups,
  readSchema,
  reconstruct,
  replayed,
  type Snapshot,
} from "./schema.ts";
