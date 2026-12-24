import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { emptyDictionary, localView, misreadView } from "./definition.ts";
import { viewClauses } from "./rejection.ts";
import { plainTable } from "./replicated.ts";
import type { MigrationSteps } from "./source.ts";
import { creates } from "./objects.ts";
import { fault } from "./changes.ts";
import { lostClause, securityProblem } from "./view-security.ts";

// Never expose this projection to the diff engine or deployment client.
// It also accepts a Keeper path, because other tools can deploy the project.
export const adaptLocal = Effect.fn("Replay.adapt")(function* (
  steps: MigrationSteps,
) {
  const adaptations: string[] = [];
  const local: MigrationSteps = [];
  // Without the clauses, nothing after this could see that one got lost.
  const lost = yield* lostClause(steps);
  if (lost) return yield* fault(lost.path, lost.reason);
  for (const step of steps) {
    // Reading the migrations already refused any clause that is not supported.
    if (step.kind === "storedView") {
      local.push({ ...step, sql: yield* localView(step.sql) });
      continue;
    }
    if (creates(step, "materialized view")) {
      // This removes clauses. Keep the ones that validation has to refuse.
      const accepted = yield* parseSql(step.sql).pipe(
        Effect.flatMap((ast) =>
          viewClauses(ast, () => true)
            ? Effect.succeed(false)
            : Effect.map(misreadView(step.sql, ast), (reason) => !reason),
        ),
        Effect.orElseSucceed(() => false),
      );
      local.push(
        accepted ? { ...step, sql: yield* localView(step.sql) } : step,
      );
      continue;
    }
    if (step.kind === "ordinaryView") {
      const problem = yield* parseSql(step.sql).pipe(
        Effect.flatMap((ast) => securityProblem(step.sql, ast)),
        Effect.orElseSucceed(() => "unreadable"),
      );
      local.push(problem ? step : { ...step, sql: yield* localView(step.sql) });
      continue;
    }
    if (step.kind === "dictionary") {
      local.push({ ...step, sql: yield* emptyDictionary(step.sql) });
      continue;
    }
    const table = yield* plainTable(step);
    if (table)
      adaptations.push(
        `${step.target}: ${table.engine} → ${table.plain} (replication unverified)`,
      );
    local.push(table ? { ...step, sql: table.sql } : step);
  }
  return { local, adaptations };
});
