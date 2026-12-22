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
const dev = Schema.Struct({
  version: Schema.optional(
    Schema.String.check(
      Schema.isPattern(/^\d{2}\.(?:[1-9]|1[0-2])(?:\.\d+\.\d+)?$/),
    ),
  ),
});
const valid = Schema.is(
  Schema.Struct({
    dev: Schema.optional(dev),
    benchmarks: Schema.optional(benchmarks),
    migrations: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
    journal: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[a-zA-Z_]\w*\.[a-zA-Z_]\w*$/)),
    ),
  }),
);
// A process that outlives one command must not see a config module it loaded
// earlier, so `reload` keys the import by the file's current contents.
export const config = Effect.fn("CLI.config")(function* (
  directory: string,
  reload = false,
) {
  const file = resolve(directory, "clickbox.config.ts");
  const data: unknown = existsSync(file)
    ? yield* importConfig(file, reload)
    : {};
  if (
    !valid(data) ||
    Object.keys(data).some(
      (key) => !["migrations", "journal", "benchmarks", "dev"].includes(key),
    )
  )
    return yield* Effect.fail(
      new Error(
        "Expected valid benchmarks, dev version, migrations path and journal database.table in " +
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
