import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { settingNames, viewParts } from "./definition.ts";
import { editorTokens } from "./model.ts";
import type { MigrationSteps } from "./source.ts";

// Replay runs a newer ClickHouse than many servers. Say before applying what
// this server may reject. A rejected CREATE changes nothing, so these are
// warnings and never decide whether a migration can run.
const found = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

// Before 26.8 a column's COMMENT had to come before its CODEC.
const commentAfterCodec = Effect.fn("OlderServer.commentAfterCodec")(function* (
  sql: string,
) {
  let depth = 0;
  let codec = false;
  for (const { text, word } of yield* editorTokens(sql)) {
    if (text === "(") depth++;
    if (text === ")") depth--;
    if (depth !== 1) continue;
    if (text === ",") codec = false;
    if (!word) continue;
    if (text.toUpperCase() === "CODEC") codec = true;
    if (codec && text.toUpperCase() === "COMMENT") return true;
  }
  return false;
});

export const olderServer = Effect.fn("OlderServer.warnings")(
  function* (steps: MigrationSteps) {
    const warnings = new Map<string, string>();
    const declared = new Map<string, readonly string[]>();
    for (const step of steps)
      if (step.kind === "create" || step.kind === "view")
        declared.set(
          step.path,
          step.kind === "create" ? [...(yield* settingNames(step.sql))] : [],
        );
    if (!declared.size) return warnings;
    const db = yield* Database;
    const names = [...new Set([...declared.values()].flat())];
    const known = new Set(
      names.length
        ? (yield* found(
            yield* db.rows(
              "SELECT name FROM system.merge_tree_settings WHERE has(JSONExtract({names:String},'Array(String)'),name) UNION ALL SELECT name FROM system.settings WHERE has(JSONExtract({names:String},'Array(String)'),name)",
              { names: JSON.stringify(names) },
            ),
          )).map((row) => row.name)
        : [],
    );
    const [server] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ version: Schema.String })]),
    )(yield* db.rows("SELECT version() AS version"));
    const [year = 0, month = 0] = server.version.split(".").map(Number);
    const beforeOrder = year < 26 || (year === 26 && month < 8);
    for (const step of steps) {
      const unknown = (declared.get(step.path) ?? []).filter(
        (name) => !known.has(name),
      );
      const reasons = [
        ...(unknown.length
          ? ["does not know the setting " + unknown.join(", ")]
          : []),
        ...(step.kind === "create" &&
        beforeOrder &&
        (yield* commentAfterCodec(step.sql))
          ? ["needs a column's COMMENT before its CODEC"]
          : []),
        // Also before 26.8.
        ...(step.kind === "view" &&
        beforeOrder &&
        (yield* viewParts(step.sql))?.commentAfterQuery
          ? ["needs a view's COMMENT before AS"]
          : []),
      ];
      if (reasons.length)
        warnings.set(
          step.path,
          "ClickHouse " +
            server.version +
            " may reject this statement. It " +
            reasons.join(" and ") +
            ".",
        );
    }
    return warnings;
    // A warning is not worth failing a plan for, for example without access.
  },
  Effect.orElseSucceed(() => new Map<string, string>()),
);
