import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { classifyMigration } from "@clickbox/core/lexer";
import { platform } from "@clickbox/core/platform";
import { reconstruct } from "../src/schema.ts";
import { validateDeployment } from "../src/validate.ts";
import { statements } from "./statements/index.ts";

const steps = (sql: readonly string[]) =>
  Effect.forEach(sql, (sql, i) =>
    Effect.map(classifyMigration(sql), (step) => ({
      ...step,
      sql,
      path: String(i),
      digest: "test",
    })),
  );

it.live("real CREATE TABLE statements replay and render the same again", () =>
  Effect.gen(function* () {
    const real = yield* steps((yield* statements).flatMap((f) => f.sql));
    expect(real.length).toBeGreaterThan(35);
    yield* validateDeployment(real);
    const replayed = yield* reconstruct(real);
    expect(replayed).toHaveLength(real.length);
    // Adoption saves the rendered statement, so it has to be admitted too.
    const rendered = yield* steps(replayed.map((t) => t.sql));
    yield* validateDeployment(rendered);
    expect(yield* reconstruct(rendered)).toEqual(replayed);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
