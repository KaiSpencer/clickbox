import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { classifyMigration } from "@clickbox/core/lexer";
import { platform } from "@clickbox/core/platform";
import { reconstruct } from "../src/schema.ts";
import { validateDeployment } from "../src/validate.ts";
import { statements, views } from "./statements/index.ts";

const steps = (sql: readonly string[]) =>
  Effect.forEach(sql, (sql, i) =>
    Effect.map(classifyMigration(sql), (step) => ({
      ...step,
      sql,
      path: String(i),
      digest: "test",
    })),
  );

const rendersTheSame = (sql: readonly string[]) =>
  Effect.gen(function* () {
    const real = yield* steps(sql);
    yield* validateDeployment(real);
    const replayed = yield* reconstruct(real);
    expect(replayed).toHaveLength(real.length);
    // Adoption saves the rendered statement, so it has to be admitted too.
    // Tables come first, because a view needs its tables.
    const isView = (sql: string) => sql.startsWith("CREATE MATERIALIZED VIEW");
    const rendered = yield* steps(
      replayed
        .map((t) => t.sql)
        .sort((a, b) => Number(isView(a)) - Number(isView(b))),
    );
    yield* validateDeployment(rendered);
    expect(yield* reconstruct(rendered)).toEqual(replayed);
    return real;
  });

it.live("real CREATE TABLE statements replay and render the same again", () =>
  Effect.gen(function* () {
    const real = yield* rendersTheSame(
      (yield* statements).flatMap((f) => f.sql),
    );
    expect(real.length).toBeGreaterThan(35);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.live("real materialized views replay and render the same again", () =>
  Effect.gen(function* () {
    let count = 0;
    for (const { sql } of yield* views) {
      const real = yield* rendersTheSame(sql);
      count += real.filter((step) => step.kind === "view").length;
    }
    expect(count).toBeGreaterThan(20);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);
