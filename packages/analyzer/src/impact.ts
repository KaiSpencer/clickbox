import * as Effect from "effect/Effect";
import { AnalysisEngine } from "@clickbox/core";
import {
  adaptLocal,
  readSchema,
  replayed,
  type Snapshot,
} from "@clickbox/migrations/local";
import type { MigrationSteps } from "@clickbox/migrations/source";
import { reviewViews } from "./review.ts";
export {
  compare,
  contract,
  reviewViews,
  type Contract,
  type Impact,
} from "./review.ts";

export const inspect = Effect.fn("Impact.inspect")(function* (
  steps: MigrationSteps,
  names?: ReadonlySet<string>,
) {
  const db = yield* AnalysisEngine;
  const tables: Snapshot = yield* replayed(
    yield* readSchema(
      { rows: (query, bindings) => db.rows(query, bindings ?? {}) },
      names,
      // A request cannot hold the names of some thousand tables.
      false,
    ),
    steps,
  );
  // Local replay erases replication details. Compare columns only for these
  // objects so neither engine equivalence nor an engine change is inferred.
  const { local } = yield* adaptLocal(steps);
  const adapted = local
    .filter((s, i) => s.sql !== steps[i]?.sql)
    .map((s) => s.target);
  return { tables, ...(yield* reviewViews(tables, steps)), adapted };
});
