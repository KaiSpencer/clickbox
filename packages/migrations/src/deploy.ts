import { parseSql } from "@clickbox/core/parser";
import * as Schema from "effect/Schema";
import { Database } from "@clickbox/core";
import * as Effect from "effect/Effect";
import {
  drift,
  fault,
  hash,
  inspectSchema,
  reconstruct,
  differences,
} from "./schema.ts";
import { classify } from "./model.ts";
import { validateDeployment } from "./validate.ts";
import { approval } from "./generate.ts";
import { load, projectId, type MigrationSteps } from "./source.ts";
import { MigrationJournal, targetIdentity } from "./journal.ts";
import { plan, UnresolvedAttempt } from "./plan.ts";
import * as Result from "effect/Result";

export const tableIdentity = Effect.fn("Migration.tableIdentity")(function* (
  name: string,
) {
  const db = yield* Database;
  const [row] = yield* db.rows(
    "SELECT toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name={name:String}",
    { name },
  );
  if (
    !row ||
    typeof row !== "object" ||
    !("uuid" in row) ||
    typeof row.uuid !== "string" ||
    /^0[-0]+$/.test(row.uuid)
  )
    return yield* fault(
      name,
      "Cannot prove table identity. A database with nonzero table UUIDs is required.",
    );
  return row.uuid;
});

const destinationView = Schema.is(
  Schema.Struct({
    targets: Schema.optional(
      Schema.Struct({
        targets: Schema.Array(
          Schema.Struct({
            kind: Schema.String,
            table_database: Schema.optional(Schema.String),
            table_name: Schema.optional(Schema.String),
          }),
        ),
      }),
    ),
  }),
);
const viewRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      db: Schema.String,
      local: Schema.String,
      name: Schema.String,
      sql: Schema.String,
    }),
  ),
);
export const liveDependencies = Effect.fn("Migration.dependencies")(function* (
  pending: MigrationSteps,
  managed: readonly { name: string; engine: string }[],
) {
  const db = yield* Database;
  // ClickHouse tracks MV source edges but omits explicit TO destinations.
  // Managed views were checked column-by-column by validateReplay.
  const checked = new Set(
    managed.filter((t) => t.engine === "MaterializedView").map((t) => t.name),
  );
  const destinations = new Map<string, string>();
  const targets = new Map<string, string>();
  for (const step of pending)
    if (
      [
        "renameTable",
        "dropTable",
        "modifyColumn",
        "dropColumn",
        "renameColumn",
      ].includes(step.kind)
    )
      targets.set(step.target, step.path);
  if (!targets.size) return;
  const views = yield* viewRows(
    yield* db.rows(
      "SELECT database AS db,currentDatabase() AS local,name,create_table_query AS sql FROM system.tables WHERE engine='MaterializedView'",
    ),
  );
  for (const row of views) {
    if (row.db === row.local && checked.has(row.name)) continue;
    const ast = yield* parseSql(row.sql).pipe(
      Effect.mapError(() =>
        fault(row.name, "Cannot inspect live view dependencies."),
      ),
    );
    if (!destinationView(ast))
      return yield* fault(row.name, "Cannot verify live view dependencies.");
    for (const dest of ast.targets?.targets ?? [])
      if (
        dest.kind === "To" &&
        dest.table_name &&
        (dest.table_database || row.db) === row.local
      )
        destinations.set(dest.table_name, row.db + "." + row.name);
  }
  for (const [target, path] of targets) {
    if (destinations.has(target))
      return yield* fault(
        path,
        "Live dependency from " +
          destinations.get(target) +
          " writes into " +
          target +
          ".",
      );
    const deps = yield* db.rows(
      `SELECT arrayJoin(arrayDistinct(arrayConcat(arrayZip(dependencies_database,dependencies_table),arrayZip(loading_dependent_database,loading_dependent_table)))) AS dep, dep.2 AS dependency, dep.1=currentDatabase() AS local_db FROM system.tables WHERE database=currentDatabase() AND name={name:String}`,
      { name: target },
    );
    for (const dep of deps)
      if (
        !dep ||
        typeof dep !== "object" ||
        !("local_db" in dep) ||
        !dep.local_db ||
        !("dependency" in dep) ||
        !checked.has(String(dep.dependency))
      )
        return yield* fault(
          path,
          "Live dependency on " +
            target +
            ". Review and remove dependent objects first.",
        );
  }
});

export const deploymentIdentity = Effect.fn("Migration.deploymentIdentity")(
  function* (
    project: string | undefined,
    expected: readonly { name: string }[],
  ) {
    const db = yield* Database;
    const identity = yield* targetIdentity(project);
    const objects = yield* db.rows(
      "SELECT name,toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND has(JSONExtract({names:String},'Array(String)'),name) ORDER BY name",
      { names: JSON.stringify(expected.map((t) => t.name)) },
    );
    return { identity, objects };
  },
);

export const preflight = Effect.fn("Migration.preflight")(function* (
  root: string,
  steps: MigrationSteps,
  pending: MigrationSteps,
  project?: string,
) {
  const applied = steps.slice(0, steps.length - pending.length);
  const risky = pending.filter((s) => classify(s).approval);
  if (
    !project &&
    !risky.length &&
    !pending.some((s) => s.kind === "renameColumn")
  )
    return undefined;
  const { changes, expected } = yield* drift(applied, root);
  if (changes.length)
    return yield* fault(
      changes.map((c) => c.name).join(", "),
      "Managed schema drift. Run clickbox schema diff before deploying.",
    );
  const names = new Set(expected.map((o) => o.name));
  // Compare ownership against the initial live snapshot. A pending DROP VIEW
  // removes the name from the simulated state before its replacement CREATE.
  const unmanaged = new Set(
    (yield* inspectSchema())
      .map((t) => t.name)
      .filter((name) => !names.has(name)),
  );
  for (const step of pending) {
    if (step.kind === "create" || step.kind === "view") {
      if (unmanaged.has(step.target))
        return yield* fault(
          step.path,
          "Existing unmanaged object " +
            step.target +
            ". Review ownership before applying.",
        );
      names.add(step.target);
    } else if (!names.has(step.target))
      return yield* fault(
        step.path,
        "Refusing to modify unmanaged object " + step.target,
      );
    if (
      step.kind === "dropView" ||
      step.kind === "dropTable" ||
      step.kind === "renameTable"
    )
      names.delete(step.target);
    if (step.kind === "renameTable") {
      if (names.has(step.to) || unmanaged.has(step.to))
        return yield* fault(
          step.path,
          "Occupied rename destination " + step.to,
        );
      names.add(step.to);
    }
  }
  if (pending.length) yield* reconstruct(steps, undefined, root);
  yield* liveDependencies(pending, expected);
  if (!risky.length) return undefined;
  const target = yield* deploymentIdentity(project, expected);
  return approval(project ?? "legacy", pending, hash([target, expected]));
});

export const compareLive = Effect.fn("Schema.compareLive")(function* (
  root: string,
) {
  const steps = yield* load(root);
  const id = yield* projectId(root);
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const pending = yield* Effect.fromResult(plan(steps, yield* journal.read));
  return yield* drift(steps.slice(0, steps.length - pending.length), root);
});

// Reconcile only a provable schema transition. A matching schema cannot
// establish that an INSERT landed, so those attempts stay blocked.
export const resolveAttempt = Effect.fn("Migration.resolve")(function* (
  root: string,
  attempt: string,
) {
  const steps = yield* load(root);
  const id = yield* projectId(root);
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const events = yield* journal.read;
  const result = plan(steps, events);
  if (
    !Result.isFailure(result) ||
    !(result.failure instanceof UnresolvedAttempt) ||
    result.failure.attempt !== attempt
  )
    return yield* fault(attempt, "Expected the exact unresolved attempt ID.");
  const path = result.failure.path;
  const index = steps.findIndex((s) => s.path === path);
  const step = steps[index]!;
  if (step.kind === "insert")
    return yield* fault(
      path,
      "Cannot prove INSERT delivery from schema. Inspect data manually.",
    );
  const { rewrites } = yield* validateDeployment(steps);
  if (
    step.kind === "renameTable" &&
    !attempt.endsWith(":" + (yield* tableIdentity(step.to)))
  )
    return yield* fault(path, "Cannot prove rename identity.");
  if (
    step.kind === "modifyColumn" &&
    !attempt.endsWith(":" + (yield* tableIdentity(step.target)))
  )
    return yield* fault(
      path,
      "Cannot prove column change on the original table.",
    );
  if (rewrites.has(path)) {
    const db = yield* Database;
    const proof = yield* db.rows(
      "SELECT 1 FROM system.query_log WHERE query_id={attempt:String} AND type='QueryFinish' AND Settings['mutations_sync']='1' AND current_database=currentDatabase() AND query={sql:String} AND NOT EXISTS (SELECT 1 FROM system.mutations WHERE database=currentDatabase() AND table={table:String} AND (NOT is_done OR latest_fail_reason!='')) LIMIT 1",
      { attempt, sql: step.sql, table: step.target },
    );
    if (!proof.length)
      return yield* fault(
        path,
        "Cannot prove synchronous rewrite completion. Inspect system.query_log and system.mutations before resolving.",
      );
  }
  const resolved = {
    phase: "verified",
    attempt,
    path,
    digest: step.digest,
  } as const;
  yield* Effect.fromResult(plan(steps, [...events, resolved]));
  const before = yield* reconstruct(steps.slice(0, index), undefined, root);
  const after = yield* reconstruct(steps.slice(0, index + 1), undefined, root);
  const names = new Set([...before, ...after].map((t) => t.name));
  if (
    !differences(before, after).length ||
    differences(after, yield* inspectSchema(names)).length
  )
    return yield* fault(
      path,
      "Cannot prove the intended change is present. No history was recorded.",
    );
  yield* journal.append(resolved);
  return { path, attempt };
});
