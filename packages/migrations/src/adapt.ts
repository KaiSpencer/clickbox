import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { InvalidMigration } from "./changes.ts";
import { emptyDictionary, localView, misreadView } from "./definition.ts";
import { viewClauses } from "./rejection.ts";
import type { MigrationSteps } from "./source.ts";
import { creates } from "./objects.ts";

const replicated = Schema.is(
  Schema.Struct({
    type: Schema.Literal("CreateQuery"),
    storage: Schema.Struct({
      engine: Schema.Struct({
        name: Schema.Literals([
          "ReplicatedMergeTree",
          "ReplicatedReplacingMergeTree",
        ]),
      }),
    }),
  }),
);

// Never expose this projection to the diff engine or deployment client.
// Remove only the two literal Keeper arguments, preserving the version key.
export const adaptLocal = Effect.fn("Replay.adapt")(function* (
  steps: MigrationSteps,
) {
  const adaptations: string[] = [];
  const local: MigrationSteps = [];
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
    if (step.kind === "dictionary") {
      local.push({ ...step, sql: yield* emptyDictionary(step.sql) });
      continue;
    }
    if (
      step.kind !== "create" ||
      !/Replicated(?:Replacing)?MergeTree/.test(step.sql)
    ) {
      local.push(step);
      continue;
    }
    const ast = yield* parseSql(step.sql).pipe(
      Effect.mapError(
        () =>
          new InvalidMigration({
            path: step.path,
            reason: "Invalid replicated table definition.",
          }),
      ),
    );
    if (!replicated(ast)) {
      local.push(step);
      continue;
    }
    const engine = ast.storage.engine.name;
    const tokens = yield* editorTokens(step.sql);
    const index = tokens.findIndex(
      (t, i) =>
        t.word &&
        t.text === engine &&
        (tokens[i - 1]?.text === "=" ||
          tokens[i - 1]?.text.toUpperCase() === "ENGINE"),
    );
    const token = tokens[index];
    if (!token)
      return yield* new InvalidMigration({
        path: step.path,
        reason: "Unrecognized engine declaration.",
      });
    let end = token.end;
    let replacement = engine.slice("Replicated".length);
    if (
      tokens[index + 1]?.text === "(" &&
      tokens[index + 2]?.text.startsWith("'")
    ) {
      if (
        tokens[index + 3]?.text !== "," ||
        !tokens[index + 4]?.text.startsWith("'") ||
        ![",", ")"].includes(tokens[index + 5]?.text ?? "")
      )
        return yield* new InvalidMigration({
          path: step.path,
          reason: "Expected two literal replication arguments.",
        });
      end = tokens[index + 5]!.end;
      if (tokens[index + 5]!.text === ",") replacement += "(";
    }
    const bytes = Buffer.from(step.sql);
    const sql =
      bytes.toString("utf8", 0, token.begin) +
      replacement +
      bytes.toString("utf8", end);
    adaptations.push(
      step.target +
        ": " +
        engine +
        " → " +
        engine.slice("Replicated".length) +
        " (replication unverified)",
    );
    local.push({ ...step, sql });
  }
  return { local, adaptations };
});
