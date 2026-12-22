import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parseSql } from "@clickbox/core/parser";
import { settingNames, viewParts } from "./definition.ts";
import { alteredSettings, codecs } from "./facts.ts";
import { editorTokens } from "./model.ts";
import type { MigrationSteps } from "./source.ts";

// Replay runs a newer ClickHouse than many servers. Say before applying what
// this server may reject. A rejected statement changes nothing, so these are
// warnings and never decide whether a migration can run.
const found = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);
// Some versions also say which codecs are experimental.
const listed = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      is_experimental: Schema.optional(Schema.Unknown),
    }),
  ),
);

// No system table lists the settings of a Memory table.
const memorySetting = /^((min|max)_(rows|bytes)_to_keep|compress)$/;

// The clauses of each column, by the server that reads them differently.
const columnClauses = Effect.fn("OlderServer.columnClauses")(function* (
  sql: string,
) {
  const tokens = yield* editorTokens(sql);
  const list = tokens[0]?.text.toUpperCase() === "ALTER" ? 0 : 1;
  let depth = 0;
  let codec = false;
  let commentAfterCodec = false;
  const ignored = new Set<string>();
  for (const [i, { text, word }] of tokens.entries()) {
    if (text === "(") depth++;
    if (text === ")") depth--;
    if (depth !== list) continue;
    if (text === ",") codec = false;
    if (!word) continue;
    const clause = text.toUpperCase();
    if (clause === "CODEC") codec = true;
    if (codec && clause === "COMMENT") commentAfterCodec = true;
    if (/^(STATISTICS|SETTINGS)$/.test(clause) && tokens[i + 1]?.text === "(")
      ignored.add(clause);
  }
  return { commentAfterCodec, ignored: [...ignored] };
});

export const olderServer = Effect.fn("OlderServer.warnings")(
  function* (steps: MigrationSteps) {
    const warnings = new Map<string, string>();
    const declared = new Map<string, readonly string[]>();
    const compressed = new Map<string, readonly string[]>();
    for (const step of steps)
      if (
        step.kind === "create" ||
        step.kind === "view" ||
        step.kind === "addColumn" ||
        step.kind === "modifyCodec"
      ) {
        declared.set(
          step.path,
          step.kind === "create" ? [...(yield* settingNames(step.sql))] : [],
        );
        if (step.kind !== "view")
          compressed.set(step.path, codecs(yield* parseSql(step.sql)));
      } else if (step.kind === "modifySetting" || step.kind === "resetSetting") {
        const { set, reset } = alteredSettings(yield* parseSql(step.sql));
        declared.set(step.path, [...set, ...reset]);
      }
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
    const offered = new Map(
      [...compressed.values()].some((list) => list.length)
        ? (yield* listed(yield* db.rows("SELECT * FROM system.codecs"))).map(
            (row) => [row.name.toLowerCase(), !Number(row.is_experimental)],
          )
        : [],
    );
    const [server] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ version: Schema.String })]),
    )(yield* db.rows("SELECT version() AS version"));
    const [year = 0, month = 0] = server.version.split(".").map(Number);
    const beforeOrder = year < 26 || (year === 26 && month < 8);
    for (const step of steps) {
      const unknown = (declared.get(step.path) ?? []).filter(
        (name) => !known.has(name) && !memorySetting.test(name),
      );
      const clauses =
        beforeOrder && compressed.has(step.path)
          ? yield* columnClauses(step.sql)
          : undefined;
      const used = [...new Set(compressed.get(step.path))];
      const missing = used.filter((name) => !offered.has(name.toLowerCase()));
      const experimental = used.filter(
        (name) => offered.get(name.toLowerCase()) === false,
      );
      const reasons = [
        ...(missing.length
          ? ["does not know the codec " + missing.join(", ")]
          : []),
        ...(experimental.length
          ? ["treats the codec " + experimental.join(", ") + " as experimental"]
          : []),
        ...(unknown.length
          ? ["does not know the setting " + unknown.join(", ")]
          : []),
        // Before 26.8 a column's COMMENT had to come before its CODEC.
        ...(clauses?.commentAfterCodec
          ? ["needs a column's COMMENT before its CODEC"]
          : []),
        // Also before 26.8.
        ...(step.kind === "view" &&
        beforeOrder &&
        (yield* viewParts(step.sql))?.commentAfterQuery
          ? ["needs a view's COMMENT before AS"]
          : []),
      ];
      // Also before 26.8, and without an error.
      const ignored = step.kind === "addColumn" ? (clauses?.ignored ?? []) : [];
      const name = "ClickHouse " + server.version;
      const warning = [
        ...(reasons.length
          ? [name + " may reject this statement. It " + reasons.join(" and ")]
          : []),
        ...(ignored.length
          ? [
              name +
                " ignores the " +
                ignored.join(" and ") +
                " of a new column, which leaves schema drift",
            ]
          : []),
      ];
      if (warning.length) warnings.set(step.path, warning.join(". ") + ".");
    }
    return warnings;
    // A warning is not worth failing a plan for, for example without access.
  },
  Effect.orElseSucceed(() => new Map<string, string>()),
);
