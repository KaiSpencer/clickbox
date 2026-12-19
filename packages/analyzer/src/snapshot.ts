import { AnalysisEngine, Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import { migrationStatements } from "@clickbox/core/lexer";
import { InvalidMigration } from "@clickbox/migrations/source";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { inspectRead } from "./query.ts";

// Opt-in, trusted schema input. Never pass snapshots to the deployment planner.
// Validate the whole file before executing any DDL in a fresh session.
function validate(tree: unknown) {
  const q = tree as Record<string, unknown>;
  const storage = q.storage as { engine?: { name?: string } } | undefined;
  if (
    q.type !== "CreateQuery" ||
    q.database !== "" ||
    !q.table ||
    q.attach ||
    q.cluster ||
    q.replace_table ||
    q.replace_view ||
    q.create_or_replace ||
    q.is_dictionary ||
    q.is_materialized_view ||
    q.as_table_function ||
    q.as_table ||
    q.has_uuid_clause ||
    !(q.is_ordinary_view
      ? q.select && !storage
      : q.columns_list &&
        !q.select &&
        /^(?:Memory|(?:Replacing|Summing|Aggregating|Collapsing|VersionedCollapsing)?MergeTree)$/.test(
          storage?.engine?.name ?? "",
        ))
  )
    throw Error(
      "Expected a local CREATE TABLE with explicit columns or CREATE VIEW",
    );
  const params = Object.create(null);
  // SHOW CREATE commonly prints the default index granularity. Only
  // exempt that storage setting, never query-level settings in a view.
  if (storage && "settings" in storage) {
    const setting = storage.settings as {
      changes?: { name: string; value: { field_type: string } }[];
    };
    if (
      setting.changes?.length !== 1 ||
      setting.changes[0]?.name !== "index_granularity" ||
      setting.changes[0].value.field_type !== "UInt64"
    )
      throw Error("Unsupported snapshot storage setting");
    inspectRead({ ...q, storage: { ...storage, settings: undefined } }, params);
  } else inspectRead(tree, params);
  if (Object.keys(params).length)
    throw Error("Schema snapshots cannot have parameters");
}
export const snapshotAnalysis = (
  path: string,
  source: string,
  joinUseNulls?: boolean,
) =>
  Layer.effect(AnalysisEngine)(
    Effect.gen(function* () {
      const statements = yield* migrationStatements(source).pipe(
        Effect.mapError(
          () =>
            new InvalidMigration({ path, reason: "Invalid schema snapshot" }),
        ),
      );
      for (const [i, sql] of statements.entries()) {
        const label = path + "#" + (i + 1);
        const tree = yield* parseSql(sql).pipe(
          Effect.mapError(
            () =>
              new InvalidMigration({
                path: label,
                reason: "Invalid schema statement",
              }),
          ),
        );
        yield* Effect.try({
          try: () => validate(tree),
          catch: (e) =>
            new InvalidMigration({
              path: label,
              reason: e instanceof Error ? e.message : "Unsupported snapshot",
            }),
        });
      }
      const db = yield* Database;
      for (const [i, sql] of statements.entries())
        yield* db.command(sql).pipe(
          Effect.mapError(
            (e) =>
              new InvalidMigration({
                path: path + "#" + (i + 1),
                reason: e.reason ?? "Cannot load snapshot statement",
              }),
          ),
        );
      if (joinUseNulls !== undefined)
        yield* db.command("SET join_use_nulls = " + Number(joinUseNulls));
      yield* db.command("SET readonly = 1");
      return { rows: db.rows };
    }),
  ).pipe(Layer.provide(Database.chdb));
