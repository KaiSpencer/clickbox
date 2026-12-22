import {
  createAbsent,
  settingRefused,
  serverException,
  startAttempt,
} from "./attempt.ts";
import { gate } from "./backfill.ts";
import {
  altersInPlace,
  classify,
  type Reviewed,
  type SingleStep,
  singleSteps,
} from "./model.ts";
import { olderServer } from "./older-server.ts";
import { replacedBy } from "./definition.ts";
import { drift, tableIds } from "./schema.ts";
import {
  createdIdentity,
  awaitRewrite,
  preflight,
  provenAbsent,
  tableIdentity,
  tableUuid,
} from "./deploy.ts";
import { Database } from "@clickbox/core";
import { validateDeployment, type ViewEdges } from "./validate.ts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  type Event,
  correction,
  pinned,
  plan,
  rejectedGrant,
  UnresolvedAttempt,
} from "./plan.ts";
import {
  InvalidMigration,
  projectId,
  load,
  type MigrationSteps,
} from "./source.ts";
import { checkReplicas } from "./replicas.ts";
import { MigrationJournal } from "./journal.ts";

export class ExecutionUncertain extends Schema.TaggedError<ExecutionUncertain>()(
  "ExecutionUncertain",
  {
    path: Schema.String,
    attempt: Schema.String,
    cause: Schema.Unknown,
  },
) {}

type Live = {
  track: boolean;
  // Table UUIDs bound into the approval, followed through renames.
  identities: Map<string, string>;
  // The tables that views replace at this point, by view.
  replaced: Map<string, string>;
  rewrites: ReadonlySet<string>;
  absent: ReadonlySet<string>;
};

const execute = Effect.fn("Migrator.execute")(function* (
  step: MigrationSteps[number],
  live?: Live,
) {
  const db = yield* Database;
  const journal = yield* MigrationJournal;
  // An approval covers the tables that existed at plan time. Refuse one
  // that was swapped in while earlier statements ran.
  const approved = live?.identities.get(step.target);
  // Such a view deletes the rows of its table.
  const table =
    step.kind === "view" && step.replaces ? step.destination : step.target;
  const wanted = live?.identities.get(table);
  if (wanted !== undefined && (yield* tableUuid(table)) !== wanted)
    return yield* new InvalidMigration({
      path: step.path,
      reason:
        table +
        " was replaced after approval. This statement did not run. Review migrate plan again.",
    });
  const nothing = live?.absent.has(step.path);
  if (nothing) yield* provenAbsent(step);
  // Keep the pre-DDL UUID with the durable attempt, even on older journals.
  const identity =
    live && altersInPlace(step.kind)
      ? yield* tableIdentity(step.target)
      : undefined;
  const attempt = crypto.randomUUID() + (identity ? ":" + identity : "");
  const start = performance.now();
  // Its UUID is final once the view is gone.
  const released =
    step.kind === "dropView" ? live?.replaced.get(step.target) : undefined;
  let settled: string | undefined;
  const record = (phase: Event["phase"]) =>
    Effect.gen(function* () {
      yield* journal.append({
        ...(phase === "succeeded" && live?.track && step.kind === "create"
          ? { table_ids: yield* createdIdentity(step.target) }
          : {}),
        ...(phase === "succeeded" && live?.track && released && settled
          ? { table_ids: tableIds([{ name: released, uuid: settled }]) }
          : {}),
        path: step.path,
        digest: step.digest,
        attempt,
        phase,
        duration_ms: String(Math.round(performance.now() - start)),
      });
    });
  yield* startAttempt(journal, {
    path: step.path,
    digest: step.digest,
    attempt,
  });
  // A durable started event blocks replay after interruption on the server.
  const result = yield* Effect.result(
    nothing
      ? Effect.void
      : db.command(step.sql, attempt, undefined, step.kind === "modifyColumn"),
  );
  if (result._tag === "Failure") {
    const error = result.failure;
    // A server exception alone does not rule out a partially executed write.
    const grant = rejectedGrant(error, step.target, step.kind === "insert");
    if (grant !== undefined) {
      yield* record("failed");
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          "ClickHouse rejected this statement (ACCESS_DENIED). Grant the required permission and retry migrate apply. Missing grant " +
          grant,
      });
    }
    if (
      step.kind === "dropTable" &&
      error.reason === "TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT" &&
      error.cause instanceof Error &&
      "code" in error.cause &&
      String(error.cause.code) === "359"
    ) {
      yield* record("failed");
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          "ClickHouse refused DROP TABLE (TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT). Review the size guard and plan again.",
      });
    }
    const refused = settingRefused(
      singleSteps([step]).map((s) => s.kind),
      error,
    );
    if (
      refused ||
      (live &&
        (step.kind === "create" || step.kind === "view") &&
        serverException(error) &&
        (yield* createAbsent(attempt, step.target)))
    ) {
      yield* record("failed");
      const history = yield* Effect.option(journal.read);
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          "ClickHouse rejected this statement (" +
          (error.reason ?? "invalid setting") +
          ") and " +
          (refused ? "changed" : "created") +
          " nothing. " +
          (error.cause instanceof Error
            ? error.cause.message.trim().slice(0, 500) + "\n"
            : "") +
          correction(
            history._tag === "Some"
              ? pinned(history.value, step.digest)
              : undefined,
          ) +
          ", then run migrate apply again.",
      });
    }
    // Without a server exception the rewrite may still be running.
    const finished =
      live?.rewrites.has(step.path) &&
      step.kind === "modifyColumn" &&
      step.dataType &&
      error.reason === undefined &&
      (yield* awaitRewrite(step.target, step.column, step.dataType, attempt));
    if (!finished) {
      yield* record("unknown").pipe(Effect.ignore);
      return yield* new ExecutionUncertain({
        path: step.path,
        attempt,
        cause: error,
      });
    }
  }
  if (
    identity &&
    (yield* tableIdentity(
      step.kind === "renameTable" ? step.to : step.target,
    ).pipe(
      Effect.mapError(
        (cause) => new ExecutionUncertain({ path: step.path, attempt, cause }),
      ),
    )) !== identity
  )
    return yield* new ExecutionUncertain({
      path: step.path,
      attempt,
      cause: "DDL changed table identity.",
    });
  if (released)
    settled = yield* tableIdentity(released).pipe(
      Effect.mapError(
        (cause) => new ExecutionUncertain({ path: step.path, attempt, cause }),
      ),
    );
  yield* record("succeeded").pipe(
    Effect.mapError(
      (cause) => new ExecutionUncertain({ path: step.path, attempt, cause }),
    ),
  );
  if (step.kind === "view" && step.replaces) {
    live?.replaced.set(step.target, step.destination);
    live?.identities.delete(step.destination);
  }
  if (released && settled) {
    live?.replaced.delete(step.target);
    live?.identities.set(released, settled);
  }
  if (
    step.kind === "renameTable" ||
    step.kind === "dropTable" ||
    step.kind === "dropView"
  ) {
    live?.identities.delete(step.target);
    if (step.kind === "renameTable" && approved !== undefined)
      live?.identities.set(step.to, approved);
  }
  return step.path;
});

const pendingSteps = Effect.fn("Migrator.plan")(function* (
  steps: MigrationSteps,
) {
  const journal = yield* MigrationJournal;
  return yield* Effect.fromResult(plan(steps, yield* journal.read));
});

// An existing installation must be verified, not partly rebuilt before the
// first collision. Only inspect objects still pending after a resumed apply.
const checkBaseline = Effect.fn("Migrator.checkBaseline")(function* (
  pending: MigrationSteps,
) {
  const baseline = pending.filter((step) =>
    /^\d{14}_adopt\/migration\.sql(?:#\d+)?$/.test(step.path),
  );
  if (!baseline.length) return;
  const db = yield* Database;
  const tables = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String })),
  )(
    yield* db.rows(
      "SELECT name FROM system.tables WHERE database = currentDatabase() AND is_temporary = 0",
    ),
  );
  const existing = new Set(tables.map((t) => t.name));
  for (const step of baseline) {
    if (step.kind !== "create" && step.kind !== "view")
      return yield* new InvalidMigration({
        path: step.path,
        reason: "An adoption baseline must contain only object definitions.",
      });
    if (existing.has(step.target))
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          step.target +
          " already exists. Verify this target with clickbox migrate adopt --apply before applying later migrations.",
      });
  }
});

// Replay the exact snapshot that was validated and fingerprinted by the mapper.
export const applySteps = Effect.fn("Migrator.applySteps")(function* (
  steps: MigrationSteps,
) {
  return yield* executePending(yield* pendingSteps(steps));
});
const applyLive = Effect.fn("Migrator.applyLive")(function* (
  root: string,
  steps: MigrationSteps,
  reviewed: Reviewed,
  id?: string,
  confirm?: string,
) {
  const history = yield* (yield* MigrationJournal).read;
  const pending = yield* Effect.fromResult(plan(steps, history));
  if (pending.length) yield* checkReplicas(!!id);
  yield* checkBaseline(pending);
  const approved = yield* preflight(
    root,
    steps,
    pending,
    reviewed,
    id,
    history,
  );
  const token = approved?.token;
  const live = {
    track: !!id,
    identities: approved?.identities ?? new Map(),
    replaced: replacedBy(steps.slice(0, steps.length - pending.length)),
    rewrites: reviewed.rewrites,
    absent: reviewed.absent,
  };
  if (token !== confirm)
    return yield* new InvalidMigration({
      path: "apply",
      reason: !token
        ? "No approval required. Remove --confirm and review migrate plan."
        : "Destructive or sensitive changes require current approval. Review migrate plan then use --confirm <token>.",
    });
  // Check all descriptors before dispatch. Earlier DDL can invalidate a
  // verified job, so refresh its fingerprint at each migration boundary.
  yield* gate(root, id, steps, pending);
  const completed: string[] = [];
  let start = 0;
  for (const [i, step] of pending.entries()) {
    if (!step.requires || (i && pending[i - 1]!.digest === step.digest))
      continue;
    completed.push(...(yield* executePending(pending.slice(start, i), live)));
    start = i;
    const blocker = yield* gate(root, id, steps, [step]);
    if (blocker)
      return yield* new InvalidMigration({
        path: blocker.path,
        reason:
          completed.length +
          " statements applied. Waiting for verified backfill. " +
          (blocker.reason ?? "Run clickbox backfill plan " + blocker.job),
      });
  }
  completed.push(...(yield* executePending(pending.slice(start), live)));
  if (pending.length && (id || token)) {
    // Compare the target as it is now with the schema validated before the
    // first statement. The inputs of that schema were read once.
    const result = yield* drift(
      steps,
      root,
      pending,
      history,
      approved?.proposed,
    );
    if (result.changes.length)
      return yield* new InvalidMigration({
        path: "apply",
        reason: "Target verification failed after apply. Inspect schema diff.",
      });
  }
  return completed;
});
const executePending = Effect.fn("Migrator.executePending")(function* (
  pending: MigrationSteps,
  live?: Live,
) {
  const journal = yield* MigrationJournal;
  if (!pending.length) return [];
  yield* journal.prepare;
  return yield* Effect.forEach(pending, (step) => execute(step, live), {
    concurrency: 1,
  });
});

function warning(step: SingleStep, reviewed: Reviewed) {
  const { kind, path } = step;
  const replacing = reviewed.replacing.get(path)?.does;
  return reviewed.absent.has(path)
    ? "Nothing to drop. No earlier migration has this, so Clickbox records the statement without running it."
    : replacing === "drop"
      ? "The table keeps the rows of the last refresh."
      : kind === "dropView" && reviewed.refreshing.has(path)
        ? "The view stops adding rows to its table. Existing rows remain."
        : kind === "dropView"
          ? "Pause ingestion before dropping the view. Inserts before replacement will be missing from the destination."
          : kind === "renameTable"
            ? "Existing references to the old name will break."
            : kind === "dropTable" || kind === "dropColumn"
              ? "Stored values will be lost."
              : kind === "modifyColumn"
                ? reviewed.rewrites.has(path)
                  ? "This change may rewrite stored data."
                  : "Historical rows without stored values can read differently."
                : [
                    ...(reviewed.expiring.has(path)
                      ? [
                          kind === "modifyTTL"
                            ? "ClickHouse applies the TTL to stored rows at once and deletes those that have expired."
                            : kind === "modifySetting"
                              ? "Changing a setting of a Memory table deletes the rows beyond its limits at once."
                              : "ClickHouse replaces expired values with the column's default.",
                        ]
                      : []),
                    ...(kind === "removeTTL" || kind === "removeColumnTTL"
                      ? [
                          "Nothing expires any more. What has expired stays deleted.",
                        ]
                      : []),
                    ...(kind === "addIndex"
                      ? [
                          "The index covers only new and merged rows. Run MATERIALIZE INDEX to index the others.",
                        ]
                      : []),
                    ...(kind === "modifyCodec"
                      ? ["The codec covers only new and merged rows."]
                      : []),
                    ...(replacing === "create" && step.kind === "view"
                      ? [
                          `Each refresh deletes all rows in ${step.destination} and replaces them with the result of this query.`,
                          ...(reviewed.refreshing.get(path)
                            ? [
                                "ClickHouse runs it as soon as it creates the view. Write EMPTY before AS to wait for the schedule.",
                              ]
                            : []),
                        ]
                      : []),
                    ...(replacing === "append"
                      ? ["Existing rows remain, and each refresh adds to them."]
                      : []),
                    ...(replacing === "change"
                      ? [
                          kind === "modifyQuery"
                            ? "The next refresh replaces the rows using the new query."
                            : "The view follows the new schedule from now on, and each refresh still replaces all rows.",
                        ]
                      : []),
                    ...(reviewed.refreshing.get(path) && replacing !== "create"
                      ? [
                          "ClickHouse runs this query as soon as it creates the view, and adds the rows to its table. Write EMPTY before AS to wait for the schedule.",
                        ]
                      : []),
                    ...(kind === "modifyRefresh" && !replacing
                      ? [
                          "The view follows the new schedule from now on. Existing rows remain unchanged.",
                        ]
                      : []),
                    ...(kind === "modifyQuery" &&
                    reviewed.refreshing.has(path) &&
                    !replacing
                      ? [
                          "The next refresh uses the new query. Existing rows remain unchanged.",
                        ]
                      : []),
                    ...(kind === "modifyQuery" && !reviewed.refreshing.has(path)
                      ? [
                          "Only rows inserted later use the new query. Existing results remain unchanged.",
                        ]
                      : []),
                    ...(kind === "dropIndex"
                      ? ["Queries may be slower without the index."]
                      : []),
                  ].join(" ") || undefined;
}

function makeMigrator(lock: Semaphore.Semaphore) {
  const run = <A, E, R>(
    root: string,
    operation: (
      steps: MigrationSteps,
      views: Map<string, ViewEdges> & Reviewed,
      id?: string,
    ) => Effect.Effect<A, E, R>,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const steps = yield* load(root);
        const views = yield* validateDeployment(steps);
        const id = yield* projectId(root);
        // A missing identity must never route a new-format project to an
        // empty legacy journal and re-submit already acknowledged writes.
        if (
          !id &&
          steps.some(
            (step) =>
              step.path.includes("/migration.sql") || step.path.includes("#"),
          )
        )
          return yield* new InvalidMigration({
            path: ".clickbox.json",
            reason:
              "Missing project ID. Restore the committed .clickbox.json before deploying.",
          });
        return yield* operation(steps, views, id).pipe(
          Effect.provide(MigrationJournal.clickhouse(id)),
        );
      }),
    );
  return {
    report: (root: string, preview = false) =>
      run(root, (steps, views, id) =>
        Effect.gen(function* () {
          const history = yield* (yield* MigrationJournal).read;
          const result = plan(steps, history);
          const blocked =
            !preview &&
            result._tag === "Failure" &&
            result.failure instanceof UnresolvedAttempt
              ? result.failure
              : undefined;
          const pending = blocked
            ? steps.slice(steps.findIndex((s) => s.path === blocked.path))
            : yield* Effect.fromResult(result);
          const rejected = new Set(
            history.filter((e) => e.phase === "failed").map((e) => e.path),
          );
          if (preview) yield* checkBaseline(pending);
          const confirmation = preview
            ? (yield* preflight(root, steps, pending, views, id, history))
                ?.token
            : undefined;
          const applied = steps.length - pending.length;
          const older = preview
            ? yield* olderServer(pending)
            : new Map<string, string>();
          return {
            ...(blocked
              ? { blocked: true, path: blocked.path, attempt: blocked.attempt }
              : {}),
            applied,
            confirmation,
            blocker: preview
              ? yield* gate(root, id, steps, pending)
              : undefined,
            pending: pending.length,
            changes: pending.map((s) => classify(s, views)),
            statements: steps.map(({ path, kind, target, sql }, i) => {
              const view = views.get(path);
              return {
                path,
                kind,
                warning:
                  [
                    ...new Set(
                      singleSteps([steps[i]!]).map((s) => warning(s, views)),
                    ),
                    older.get(path),
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined,
                target,
                sql,
                state:
                  i < applied
                    ? "applied"
                    : path === blocked?.path
                      ? "blocked"
                      : "pending",
                rejected:
                  !preview && i >= applied && rejected.has(path)
                    ? true
                    : undefined,
                backfill:
                  view && !view.refresh && i >= applied
                    ? {
                        source: view.source,
                        destination: view.destination,
                        message:
                          "Existing rows are not processed by this view. Review historical coverage before backfilling.",
                      }
                    : undefined,
              };
            }),
          };
        }),
      ),
    inspect: (root: string) => run(root, pendingSteps),
    apply: (root: string, confirm?: string) =>
      run(root, (steps, views, id) =>
        applyLive(root, steps, views, id, confirm),
      ),
  };
}
export class Migrator extends Context.Service<
  Migrator,
  ReturnType<typeof makeMigrator>
>()("@clickbox/Migrator") {
  static layer = Layer.effect(Migrator)(
    Effect.map(Semaphore.make(1), makeMigrator),
  );
}
export const apply = (root: string) =>
  Effect.flatMap(Migrator, (m) => m.apply(root));
export const inspect = (root: string) =>
  Effect.flatMap(Migrator, (m) => m.inspect(root));

export { correction, DivergentHistory, UnresolvedAttempt } from "./plan.ts";
