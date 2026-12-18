import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { importConfig } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const valid = Schema.is(
  Schema.Struct({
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
    Object.keys(data).some((key) => !["migrations", "journal"].includes(key))
  )
    return yield* Effect.fail(
      new Error(
        "Expected migrations path and journal database.table in " + file,
      ),
    );
  return {
    ...data,
    migrations: data.migrations
      ? resolve(directory, data.migrations)
      : undefined,
  };
});
