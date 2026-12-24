import * as Effect from "effect/Effect";
import { AnalysisEngine } from "@clickbox/core";
import {
  adaptLocal,
  readSchema,
  replayed,
  type Snapshot,
} from "@clickbox/migrations/local";
import { plainInvoker } from "@clickbox/migrations/definition";
import { creates } from "@clickbox/migrations/objects";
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
  const found: Snapshot = yield* replayed(
    yield* readSchema(
      { rows: (query, bindings) => db.rows(query, bindings ?? {}) },
      names,
      // A request cannot hold the names of some thousand tables.
      false,
    ),
    steps,
  );
  // A server can say INVOKER where the migrations say nothing.
  const tables = yield* Effect.forEach(found, (t) =>
    t.engine === "View"
      ? Effect.map(plainInvoker(t.sql), (sql) => ({ ...t, sql }))
      : Effect.succeed(t),
  );
  // Local replay erases replication details. Compare columns only for these
  // objects so neither engine equivalence nor an engine change is inferred.
  // An ordinary view only loses its security clause, which replayed puts back.
  const { local } = yield* adaptLocal(steps);
  const adapted = local
    .filter((s, i) => s.sql !== steps[i]?.sql && !creates(s, "view"))
    .map((s) => s.target);
  return { tables, ...(yield* reviewViews(tables, steps)), adapted };
});
