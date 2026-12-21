import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { importConfig } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const percent = Schema.optional(
  Schema.String.check(Schema.isPattern(/^\d+(?:\.\d+)?%$/)),
);
const benchmarks = Schema.Struct({
  directory: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  iterations: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 1000 })),
  ),
  warmup: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  failOnRegression: Schema.optional(Schema.Boolean),
  failOnChange: Schema.optional(Schema.Boolean),
  thresholds: Schema.optional(
    Schema.Struct({ duration: percent, memory: percent, rowsRead: percent }),
  ),
});
export type Options = typeof benchmarks.Type;
const valid = Schema.is(
  Schema.Struct({
    benchmarks: Schema.optional(benchmarks),
    migrations: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
    journal: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[a-zA-Z_]\w*\.[a-zA-Z_]\w*$/)),
    ),
  }),
);
export const config = Effect.fn("CLI.config")(function* (directory: string) {
  const file = resolve(directory, "clickbox.config.ts");
  const data: unknown = existsSync(file) ? yield* importConfig(file) : {};
  if (
    !valid(data) ||
    Object.keys(data).some(
      (key) => !["migrations", "journal", "benchmarks"].includes(key),
    )
  )
    return yield* Effect.fail(
      new Error(
        "Expected valid benchmarks, migrations path and journal database.table in " +
          file,
      ),
    );
  return {
    ...data,
    migrations: data.migrations
      ? resolve(directory, data.migrations)
      : undefined,
  };
});
