import { checkAppliedViews, outdatedUntilLater } from "./target-views.ts";
import {
  createAbsent,
  exchangeAbsent,
  settingRefused,
  serverException,
  startAttempt,
} from "./attempt.ts";
import {
  checkUnfinished,
  filledBy,
  gate,
  jobsWithoutFiles,
  safely,
} from "./backfill.ts";
import {
  altersInPlace,
  changesParts,
  exchange,
  classify,
  mayReplace,
  rebuildsIn,
  type Reviewed,
  singleSteps,
  waits,
} from "./model.ts";
import { checkCopied, checkLateWrites, waitingRebuild } from "./rebuild.ts";
import {
  additions,
  clearedLater,
  notReady,
  reused,
  waiting,
} from "./leftovers.ts";
import {
  awaitParts,
  keepsFailing,
  mutationsBefore,
  readsStored,
} from "./projection-parts.ts";
import { olderServer } from "./older-server.ts";
import { hiddenWarnings } from "./hidden.ts";
import { replacedBy } from "./definition.ts";
import { checkDeployer } from "./view-rights.ts";
import { drift, tableIds } from "./schema.ts";
import {
  createdIdentity,
  ownIdentity,
  awaitRewrite,
  preflight,
  provenAbsent,
  resolveAttempt,
  asPlanned,
  checkDictionaryDrop,
  createdUuid,
  managedAfter,
  dropWarning,
  nothingCreated,
  provenIdentity,
  tableIdentity,
  tableUuid,
} from "./deploy.ts";
import { Database, refusedSetting } from "@clickbox/core";
import { fault } from "./changes.ts";
import { review } from "./review.ts";
import { validateDeployment, type ViewEdges } from "./validate.ts";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  type Event,
  correction,
  neverSent,
  pinned,
  plan,
  rejectedCollection,
  rejectedGrant,
  statedBy,
  UnresolvedAttempt,
  newAttempts,
} from "./plan.ts";
import {
  externalSteps,
  adoptionSteps,
  InvalidMigration,
  projectId,
  load,
  type MigrationSteps,
} from "./source.ts";
import { sameStored, type StoredDrop } from "./stored-drops.ts";
import { adviseReplicas, checkReplicas } from "./replicas.ts";
import { ExactJournals, MigrationJournal, recordsTables } from "./journal.ts";
import { creates } from "./objects.ts";
import {
  ActiveCluster,
  everyRow,
  lookAgain,
  onCluster,
  readHistory,
  type Project,
  warnStop,
} from "./cluster.ts";
import * as Result from "effect/Result";

export class ExecutionUncertain extends Schema.TaggedError<ExecutionUncertain>()(
  "ExecutionUncertain",
  {
    path: Schema.String,
    attempt: Schema.String,
    cause: Schema.Unknown,
    // What to do, if that is known.
    reason: Schema.optional(Schema.String),
    // ClickHouse confirmed it, but something else is still missing.
    accepted: Schema.optional(Schema.Boolean),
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
  // The names that each statement adds.
  added: Effect.Success<ReturnType<typeof additions>>;
  // The projections that a later statement of this run clears.
  cleared: Effect.Success<ReturnType<typeof clearedLater>>;
  // The statements that ran before this run.
  earlier: ReadonlySet<string>;
  // What exists from migrations before a statement.
  managed: (step: MigrationSteps[number]) => ReturnType<typeof managedAfter>;
  // The ones that the approval of a drop covers.
  others: Effect.Success<ReturnType<typeof preflight>>["others"];
  // Statements on ordinary views.
  ordinary: Reviewed["ordinary"];
  replacedDictionaries: Reviewed["replacedDictionaries"];
  // Drops of views that keep their own rows, with what the approval covers.
  stored: ReadonlyMap<string, StoredDrop>;
  // Attempts in the journal at plan time, and those of this process.
  attempts: Set<string>;
  // A backfill can start between two statements.
  unfinished: (
    step: MigrationSteps[number],
  ) => Effect.Effect<
    void,
    Effect.Error<ReturnType<typeof checkUnfinished | typeof checkCopied>>,
    Database
  >;
  // The statements that create the new table of a rebuild. The journal must
  // record its UUID.
  fresh: ReadonlySet<string>;
  own: (
    path: string,
  ) => Effect.Effect<
    string | undefined,
    Effect.Error<ReturnType<typeof ownIdentity>>,
    Database
  >;
  // A later statement can fail, and no other run would look again.
  after: (step: MigrationSteps[number]) => ReturnType<typeof checkLateWrites>;
};

// Two processes can plan the same swap, and the second one would undo the first.
// Each writes that it started and only then reads the journal, so whoever wrote
// later always sees the other. It stops, and it has sent nothing. If both see
// each other, both stop. Any attempt that this process neither planned from nor
// made counts, also one that has finished, and one for another statement: a
// migration can have another name elsewhere.
const soleAttempt = Effect.fn("Migrator.soleAttempt")(function* (
  path: string,
  attempt: string,
  digest: string,
  known: ReadonlySet<string>,
) {
  const journal = yield* MigrationJournal;
  const history = yield* Effect.result(journal.read);
  const current =
    history._tag === "Success" &&
    // An answer without this attempt is too old to show the others.
    history.success.some((e) => e.attempt === attempt);
  if (current && !newAttempts(history.success, known)) return;
  const recorded = yield* Effect.isSuccess(
    journal.append({ path, digest, attempt, phase: "failed" }),
  );
  return yield* new InvalidMigration({
    path,
    reason:
      (current
        ? "Another migrate apply has run statements since this one started. "
        : "Cannot read the journal to check for another migrate apply. ") +
      "This one did not send the statement, because a second swap undoes the first. " +
      (recorded
        ? "Make sure that no other apply is running, check migrate status, then run migrate apply again if the swap is still pending."
        : `It could not record that, so attempt ${attempt} stays blocked. See the recovery guide.`),
  });
});

const execute = Effect.fn("Migrator.execute")(function* (
  step: MigrationSteps[number],
  live?: Live,
) {
  const db = yield* Database;
  const journal = yield* MigrationJournal;
  // An approval covers the tables that existed at plan time. Refuse one
  // that was swapped in while earlier statements ran.
  const approved = live?.identities.get(step.target);
  const cluster = live ? yield* ActiveCluster : undefined;
  if (cluster) {
    yield* cluster.check(step.path);
    yield* cluster.checkSources(step);
    // Somebody else can still be changing this table.
    const earlier = yield* cluster.arrived(step, Date.now());
    if (earlier.is === "open")
      return yield* new InvalidMigration({
        path: step.path,
        reason: `Not every replica has the earlier changes of ${step.target} yet. This statement was not sent. Check system.replication_queue on each server, then run migrate apply again.`,
      });
  }
  // A view that lacks rows of its other tables writes too little, for good.
  if (cluster && step.kind === "insert") {
    const { stored } = cluster.throughViews(step.target, step.path);
    if (stored.length)
      yield* cluster.ready(step, stored, "This INSERT was not sent, because ");
  }
  // Such a view deletes the rows of its table.
  const table =
    step.kind === "view" && step.replaces ? step.destination : step.target;
  const replaced = (name: string) =>
    new InvalidMigration({
      path: step.path,
      reason:
        name +
        " was replaced after approval. This statement did not run. Review migrate plan again.",
    });
  const unchanged = (name: string, uuid: string | undefined) => {
    const wanted = live?.identities.get(name);
    return wanted === undefined || uuid === wanted
      ? Effect.void
      : replaced(name);
  };
  // What has these names now. An object that does not exist has none, and one in
  // an Ordinary database has only zeros. The last check before the statement must
  // give the same answer. An attempt that needs a UUID as proof records this one.
  const seen = new Map<string, string | undefined>();
  for (const name of step.kind === "exchangeTables"
    ? [step.target, step.to]
    : [table])
    if (live) {
      seen.set(name, yield* tableUuid(name));
      yield* unchanged(name, seen.get(name));
    }
  // Before the attempt is recorded. So if its outcome is lost, nothing had this
  // name when it started, and a dictionary with the same definition is its own.
  const replacesDictionary = live?.replacedDictionaries.get(step.path);
  if (live && step.kind === "dictionary" && !replacesDictionary)
    yield* asPlanned(step, undefined);
  const identified = !!live?.fresh.has(step.path);
  if (identified) yield* recordsTables(step.path);
  const stored = live?.stored.get(step.path);
  // Somebody dropped it before the plan.
  const gone = !!stored && !stored.table;
  const nothing = gone || live?.absent.has(step.path);
  if (nothing && !gone) yield* provenAbsent(step);
  // `clickbox rebuild run` copies the rows. The check right before the swap
  // decides whether they are all there.
  const copied = !!live && step.kind === "insert" && !!step.copy;
  // Keep the pre-DDL UUID with the durable attempt, even on older journals.
  const identity =
    live && (altersInPlace(step.kind) || cluster?.changes(step))
      ? yield* provenIdentity(step.target, seen.get(step.target))
      : undefined;
  // The two tables of a swap, in the order of their names before it.
  const other =
    identity && step.kind === "exchangeTables"
      ? yield* provenIdentity(step.to, seen.get(step.to))
      : undefined;
  // What CREATE OR REPLACE may replace. Its UUID shows later whether the
  // statement ran.
  const old = mayReplace(step) ? live?.identities.get(step.target) : undefined;
  if (live && replacesDictionary && !old)
    return yield* new InvalidMigration({
      path: step.path,
      reason: `Cannot tell which dictionary ${step.target} was planned to be replaced. Review migrate plan again.`,
    });
  const unsent = (reason: string) =>
    new InvalidMigration({
      path: step.path,
      reason: reason + " This statement was not sent.",
    });
  if (live) {
    const reason = yield* notReady(
      step.target,
      live.added.get(step.path) ?? [],
    );
    if (reason) return yield* unsent(reason);
  }
  const sender =
    live && !nothing ? yield* waiting(step) : { db, refused: undefined };
  if (sender.refused !== undefined) return yield* unsent(sender.refused);
  if (live) {
    // Before it is sent, so that a lost reply cannot hide this.
    const notes = yield* reused(
      new Map([[step.path, live.added.get(step.path) ?? []]]),
      [step],
      (path) => live.earlier.has(path),
      live.cleared,
    );
    for (const note of notes.values())
      yield* Console.error("Clickbox: " + note);
  }
  const parts = !!live && !nothing && changesParts(step.kind);
  const before = parts ? yield* mutationsBefore(step) : undefined;
  if (before?.refused !== undefined) return yield* unsent(before.refused);
  const version = yield* (
    cluster?.versionBefore(step) ?? Effect.succeed(undefined)
  ).pipe(
    Effect.mapError((error) =>
      unsent(`Clickbox cannot read this table in Keeper. ${error.message}`),
    ),
  );
  // The table comes last, because that is how `migrate resolve` finds it.
  const attempt = [
    crypto.randomUUID(),
    // For replicated tables, Keeper has the number, and it is in `version`.
    version ?? before?.mark,
    identity,
    other,
    old,
  ]
    .filter(Boolean)
    .join(":");
  const start = performance.now();
  // Its UUID is final once the view is gone.
  const released =
    step.kind === "dropView" ? live?.replaced.get(step.target) : undefined;
  let settled: string | undefined;
  let created: string | undefined;
  const record = (phase: Event["phase"]) =>
    journal.append(
      {
        ...(live?.track && created
          ? { table_ids: tableIds([{ name: step.target, uuid: created }]) }
          : {}),
        ...(phase === "succeeded" &&
        live?.track &&
        step.kind === "exchangeTables" &&
        identity &&
        other
          ? {
              table_ids: tableIds([
                { name: step.target, uuid: other },
                { name: step.to, uuid: identity },
              ]),
            }
          : {}),
        ...(phase === "succeeded" && live?.track && released && settled
          ? { table_ids: tableIds([{ name: released, uuid: settled }]) }
          : {}),
        path: step.path,
        digest: step.digest,
        attempt,
        phase,
        duration_ms: String(Math.round(performance.now() - start)),
      },
      identified && phase === "succeeded",
    );
  live?.attempts.add(attempt);
  const position = cluster ? yield* cluster.position : undefined;
  yield* startAttempt(journal, {
    path: step.path,
    digest: step.digest,
    attempt,
  }).pipe(
    Effect.mapError((error) =>
      cluster
        ? unsent(
            `Not every replica confirmed the start of this statement in the history. ${error.message}`,
          )
        : error,
    ),
  );
  // Without a live target, no other process can take part.
  if (step.kind === "exchangeTables" && live) {
    yield* soleAttempt(step.path, attempt, step.digest, live.attempts);
    // A backfill can have recorded its first batch since the plan. One
    // that records it later sees this attempt and stops: see checkMigrations.
    // From here on `rebuild restart` sees it too, so the tables are final.
    yield* live.unfinished(step).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          yield* unchanged(step.target, yield* tableUuid(step.target));
          yield* unchanged(step.to, yield* tableUuid(step.to));
        }),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const recorded = yield* Effect.isSuccess(record("failed"));
          return yield* new InvalidMigration({
            path: step.path,
            reason:
              ("reason" in error && error._tag === "InvalidMigration"
                ? error.reason
                : "Cannot check for a started backfill. " + error.message) +
              " This statement was not sent." +
              (recorded
                ? ""
                : ` Clickbox could not record that, so attempt ${attempt} stays blocked. See the recovery guide.`),
          });
        }),
      ),
    );
  }
  const last = Effect.gen(function* () {
    // The last look before this is recorded.
    if (gone) return yield* sameStored(step.path, stored);
    if (step.kind === "dropView")
      return yield* asPlanned(
        step,
        approved,
        live?.ordinary.has(step.path) ? "View" : "MaterializedView",
        stored,
      );
    if (step.kind === "ordinaryView" || step.kind === "dictionary")
      return yield* asPlanned(
        step,
        old,
        step.kind === "ordinaryView" ? "View" : "Dictionary",
      );
    if (step.kind === "dropDictionary")
      return yield* asPlanned(step, approved, "Dictionary");
    if ((yield* tableUuid(table)) !== seen.get(table))
      return yield* replaced(table);
  });
  // Writing to the journal takes time. So right before Clickbox sends a statement
  // that changes, renames or drops something, or replaces its rows, that must
  // still be what was recorded. A swap is checked above, and an insert before
  // the attempt.
  if (
    live &&
    (!nothing || gone) &&
    step.kind !== "insert" &&
    step.kind !== "exchangeTables" &&
    (!creates(step) ||
      step.kind === "ordinaryView" ||
      (step.kind === "dictionary" && step.replace) ||
      (step.kind === "view" && step.replaces))
  )
    yield* (
      // Something can use what it takes away since the plan. This needs several
      // queries, so look at the target itself after them.
      (
        step.kind === "dropDictionary" ||
        (step.kind === "dictionary" && replacesDictionary?.takes)
          ? checkDictionaryDrop(step, live.managed(step), live.others)
          : Effect.void
      ).pipe(
        Effect.andThen(last),
        Effect.catch((error) =>
          Effect.gen(function* () {
            const recorded = yield* Effect.isSuccess(record("failed"));
            return yield* new InvalidMigration({
              path: step.path,
              reason:
                ("reason" in error && error._tag === "InvalidMigration"
                  ? // It can be about another object.
                    (error.path === step.path ? "" : error.path + ": ") +
                    error.reason
                  : "Cannot check this change against the target. " +
                    error.message) +
                " This statement was not sent." +
                (recorded
                  ? ""
                  : ` Clickbox could not record that, so attempt ${attempt} stays blocked. See the recovery guide.`),
            });
          }),
        ),
      )
    );
  // A replica can have come since the start was recorded. Nothing can be added to
  // the history then, so the attempt stays open.
  if (cluster)
    yield* cluster
      .check(step.path)
      .pipe(
        Effect.mapError((error) =>
          unsent(
            `${error._tag === "InvalidMigration" ? error.reason : "Clickbox cannot check the replicas."} Attempt ${attempt} stays open. See https://clickbox.dev/docs/recovery#replicated-tables.`,
          ),
        ),
      );
  // A durable started event blocks replay after interruption on the server.
  const sent = yield* Effect.result(
    nothing || copied
      ? Effect.void
      : (step.kind === "insert"
          ? (sender.db.withSettings?.(cluster ? everyRow : viewErrors) ??
            sender.db)
          : sender.db
        ).command(
          step.sql,
          attempt,
          undefined,
          step.kind === "modifyColumn" || changesParts(step.kind),
        ),
  );
  // The rows are there, but maybe not on every replica. Every server confirms this
  // row of the history in Keeper, so after it each one also sees the insert there.
  const noted = !!cluster && step.kind === "insert" && sent._tag === "Success";
  if (noted)
    yield* record("confirmed").pipe(
      Effect.mapError(
        (cause) =>
          new ExecutionUncertain({
            path: step.path,
            attempt,
            cause,
            accepted: true,
            reason:
              "ClickHouse accepted this INSERT, but Clickbox could not confirm that every replica has this in the history. Nothing more was sent. Do not insert the rows again. Make sure that all replicas are online, then run migrate resolve on the server that ran it.",
          }),
      ),
    );
  const shared =
    cluster && !nothing
      ? yield* cluster.outcome(
          step,
          attempt,
          sent._tag === "Failure" ? sent.failure : undefined,
          position,
        )
      : undefined;
  if (shared?.is === "open") {
    if (!noted) yield* record("unknown").pipe(Effect.ignore);
    return yield* new ExecutionUncertain({
      path: step.path,
      attempt,
      cause: sent._tag === "Failure" ? sent.failure : undefined,
      reason: shared.reason + (shared.next ?? lookAgain),
      accepted: sent._tag === "Success",
    });
  }
  // The DDL log can show that it ran although the answer was lost.
  const result = shared?.is === "done" ? Result.succeed(undefined) : sent;
  // ClickHouse waits for the mutation, so a good answer means that it is done.
  // After any other one, only the mutation shows it.
  const state =
    parts &&
    !cluster &&
    result._tag === "Failure" &&
    rejectedGrant(result.failure, step.target, false) === undefined
      ? yield* awaitParts(step, attempt, !!serverException(result.failure))
      : undefined;
  if (result._tag === "Failure" && state?.is === "stopped") {
    yield* record("failed");
    const history = yield* Effect.option(journal.read);
    const { reason, cause } = result.failure;
    return yield* new InvalidMigration({
      path: step.path,
      reason:
        "ClickHouse did not finish this statement" +
        (reason ? ` (${reason})` : "") +
        ". No rows changed, and it is safe to send it again. " +
        (cause instanceof Error
          ? cause.message.trim().slice(0, 500) + "\n"
          : "") +
        correction(
          history._tag === "Some"
            ? pinned(history.value, step.digest)
            : undefined,
        ) +
        " if it was not stopped on purpose, then run migrate apply again.",
    });
  }
  if (result._tag === "Failure" && state && state.is !== "done") {
    if (state.is === "failed")
      yield* Console.error("Clickbox: " + keepsFailing(step, state));
    yield* record("unknown").pipe(Effect.ignore);
    return yield* new ExecutionUncertain({
      path: step.path,
      attempt,
      cause: result.failure,
    });
  }
  if (result._tag === "Failure" && !state) {
    const error = result.failure;
    // A server exception alone does not rule out a partially executed write.
    // With replicated tables, only this proves that nothing ran.
    const unproven = cluster && shared?.is !== "refused";
    const grant = unproven
      ? undefined
      : (rejectedGrant(error, step.target, step.kind === "insert") ??
        (step.kind === "exchangeTables"
          ? rejectedGrant(error, step.to, false)
          : step.kind === "dictionary"
            ? rejectedCollection(error, step.collection)
            : undefined));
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
      !unproven &&
      (step.kind === "dropTable" || stored) &&
      error.reason === "TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT" &&
      error.cause instanceof Error &&
      "code" in error.cause &&
      String(error.cause.code) === "359"
    ) {
      yield* record("failed");
      return yield* new InvalidMigration({
        path: step.path,
        reason: `ClickHouse refused DROP ${stored ? "VIEW" : "TABLE"} (TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT). Review the size guard and plan again.`,
      });
    }
    const swapRefused =
      step.kind === "exchangeTables" &&
      !!identity &&
      !!other &&
      serverException(error) &&
      (yield* exchangeAbsent(attempt, step, [identity, other]));
    const refused = cluster
      ? shared?.is === "refused"
      : settingRefused(
          singleSteps([step]).map((s) => s.kind),
          error,
        );
    if (
      refused ||
      (!cluster &&
        live &&
        creates(step) &&
        serverException(error) &&
        (yield* createAbsent(attempt, step.target, old)) &&
        (yield* nothingCreated(step, old))) ||
      (!cluster && swapRefused)
    ) {
      yield* record("failed");
      const history = yield* Effect.option(journal.read);
      return yield* new InvalidMigration({
        path: step.path,
        reason:
          "ClickHouse rejected this statement (" +
          (error.reason ?? "invalid setting") +
          ") and " +
          (refused || swapRefused || old ? "changed" : "created") +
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
      // This looks only at one server.
      !cluster?.changes(step) &&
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
  const moved: [string, string | undefined][] =
    step.kind === "exchangeTables"
      ? [
          [step.target, other],
          [step.to, identity],
        ]
      : [[step.kind === "renameTable" ? step.to : step.target, identity]];
  for (const [name, expected] of moved)
    if (
      expected &&
      (yield* tableIdentity(name).pipe(
        Effect.mapError(
          (cause) =>
            new ExecutionUncertain({ path: step.path, attempt, cause }),
        ),
      )) !== expected
    )
      return yield* new ExecutionUncertain({
        path: step.path,
        attempt,
        cause: "DDL changed table identity.",
      });
  const uncertain = Effect.mapError(
    (cause: unknown) =>
      new ExecutionUncertain({
        path: step.path,
        attempt,
        cause,
        ...(noted
          ? {
              accepted: true,
              reason:
                "Every replica has the rows of this INSERT, but Clickbox could not confirm that in the history. Do not insert the rows again. Make sure that all replicas are online, then run migrate apply again.",
            }
          : {}),
        ...(!noted && cluster && cause instanceof InvalidMigration
          ? {
              reason: `The statement ran, but Clickbox could not record that. ${cause.reason} Then run migrate resolve.`,
            }
          : {}),
      }),
  );
  if (released) settled = yield* tableIdentity(released).pipe(uncertain);
  if (live && step.kind === "create")
    created = yield* (
      identified ? live.own(step.path) : createdIdentity(step.target)
    ).pipe(uncertain);
  // `migrate resolve` can have ended this attempt, and then another command can
  // have replaced the table before its UUID was read above. While the attempt is
  // open, nothing else runs.
  if (
    live?.track &&
    (identified || created || settled) &&
    (yield* journal.read.pipe(uncertain)).some(
      (e) => e.attempt === attempt && e.phase === "verified",
    )
  )
    return yield* new InvalidMigration({
      path: step.path,
      reason:
        "This statement ran, and migrate resolve recorded it before this command did. Nothing more was run. Check migrate status, then run migrate apply again.",
    });
  if (identified && !created)
    return yield* new ExecutionUncertain({
      path: step.path,
      attempt,
      cause: `${step.target} is not empty or not as the migration defines it, so it can be another table.`,
    });
  yield* record(noted ? "verified" : "succeeded").pipe(uncertain);
  // Nobody approved it, but a later statement must still find this one.
  if (created) live?.identities.set(step.target, created);
  if (creates(step, "view", "materialized view", "dictionary") && live)
    live.identities.set(
      step.target,
      yield* createdUuid(
        step.path,
        step.target,
        step.kind === "dictionary"
          ? "Dictionary"
          : step.kind === "ordinaryView"
            ? "View"
            : "MaterializedView",
        step.kind === "ordinaryView" ? step.sql : undefined,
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
  if (step.kind === "exchangeTables" && live)
    exchange(live.identities, step.target, step.to);
  if (
    step.kind === "renameTable" ||
    step.kind === "dropTable" ||
    step.kind === "dropDictionary" ||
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
  const baseline = yield* adoptionSteps(pending);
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
// The caller knows which steps ran. The journal cannot tell, because it orders
// them by path, and a desired schema has its tables before its views.
export const applySteps = Effect.fn("Migrator.applySteps")(function* (
  steps: MigrationSteps,
) {
  return yield* executePending(steps);
});
// Settings of a user can cut results short, filter them or take them from a
// cache, all without an error. Then a swap could miss an open insert, a started
// job, another table or a late write, so everything around it runs without them.
const forSwaps = Effect.fnUntraced(function* <A, E, R>(
  steps: MigrationSteps,
  operation: (history: readonly Event[]) => Effect.Effect<A, E, R>,
) {
  const journal = yield* MigrationJournal;
  const history = yield* journal.read;
  const planned = plan(steps, history);
  const pending = planned._tag === "Success" ? planned.success : [];
  if (
    !pending.some((step) => step.kind === "exchangeTables") &&
    !rebuildsIn(steps).some((r) => pending.includes(r.rename))
  )
    // Do not read again. Another answer could show a swap as pending.
    return yield* operation(history);
  const safe = yield* safely("migrate");
  return yield* Effect.flatMap(journal.read, operation).pipe(
    Effect.provideService(Database, safe),
    Effect.provideService(ExactJournals, true),
  );
});
// An earlier run gave up waiting for all replicas. Look again, and send nothing.
// One that only started can still belong to another run, so that stays blocked.
const finishAccepted = Effect.fn("Migrator.finishAccepted")(function* (
  root: string,
  steps: MigrationSteps,
) {
  if (!(yield* ActiveCluster)) return;
  const events = yield* (yield* MigrationJournal).read;
  const result = plan(steps, events);
  if (
    result._tag === "Success" ||
    !(result.failure instanceof UnresolvedAttempt)
  )
    return;
  const { path, attempt } = result.failure;
  if (
    !events.some(
      (e) =>
        e.attempt === attempt &&
        (e.phase === "unknown" || e.phase === "confirmed"),
    )
  )
    return;
  const settled = yield* resolveAttempt(root, attempt);
  if (settled.rejected)
    return yield* new InvalidMigration({
      path,
      reason:
        "ClickHouse refused this statement in an earlier run and changed nothing. Correct the cause, then run migrate apply again.",
    });
});
// An account can ignore errors in views. A seed would then leave rows out of the
// table of a view, and nothing would say so.
const viewErrors = { materialized_views_ignore_errors: "0" };
// Before anything is recorded, or a seed that the server refuses would stay open.
const checkViewErrors = Effect.fn("Migrator.checkViewErrors")(function* (
  pending: MigrationSteps,
) {
  const seed = pending.find((step) => step.kind === "insert" && !step.copy);
  const db = yield* Database;
  if (!seed || !db.withSettings) return;
  yield* db
    .withSettings(viewErrors)
    .rows("SELECT 1")
    .pipe(
      Effect.mapError((error) =>
        refusedSetting(error)
          ? fault(
              seed.path,
              "This account ignores errors in materialized views, so an INSERT could leave rows out of the table of a view without an error, and the server does not let Clickbox change that. Set materialized_views_ignore_errors = 0 for the account or in its settings profile, or allow the change there. Nothing was sent.",
            )
          : error,
      ),
    );
});
const applyLive = Effect.fn("Migrator.applyLive")(function* (
  root: string,
  steps: MigrationSteps,
  reviewed: Reviewed,
  history: readonly Event[],
  id?: string,
  confirm?: string,
) {
  const pending = yield* Effect.fromResult(plan(steps, history));
  const cluster = yield* ActiveCluster;
  if (!cluster)
    yield* (pending.length ? checkReplicas : adviseReplicas)({
      project: !!id,
      // A prerequisite is read from the history of the backfills.
      jobs: pending.some((step) => step.requires),
    }).pipe(Effect.andThen(checkViewErrors(pending)));
  else if (pending.length) {
    const obstacle = yield* cluster.obstacle(pending);
    if (obstacle) return yield* new InvalidMigration(obstacle);
    yield* cluster.start(pending);
    // This server can have got the journal since the history was read.
    if (!history.length && (yield* (yield* MigrationJournal).read).length)
      return yield* new InvalidMigration({
        path: "apply",
        reason:
          "This server got the migration history only now. Nothing was sent. Run migrate apply again.",
      });
  }
  yield* checkBaseline(pending);
  const copyStop = yield* waitingRebuild(
    root,
    id,
    steps,
    pending,
    history,
    true,
  );
  const now = pending.slice(0, copyStop?.index);
  const missingJobs = yield* jobsWithoutFiles(root, id, now);
  const approved = yield* preflight(
    root,
    steps,
    pending,
    reviewed,
    id,
    history,
    confirm !== undefined,
    missingJobs,
    now,
  );
  yield* checkDeployer(now);
  const { token, sensitive } = approved;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const live = {
    track: !!id,
    identities: approved.identities,
    replaced: replacedBy(steps.slice(0, steps.length - pending.length)),
    rewrites: reviewed.rewrites,
    absent: reviewed.absent,
    added: yield* additions(steps, reviewed.absent, reviewed.idle),
    cleared: yield* clearedLater(pending, reviewed.absent, reviewed.idle),
    earlier: new Set(
      steps.slice(0, steps.length - pending.length).map((step) => step.path),
    ),
    managed: (step: MigrationSteps[number]) =>
      managedAfter(
        steps.slice(
          0,
          steps.findIndex((s) => s.path === step.path),
        ),
      ),
    others: approved.others,
    stored: approved.stored ?? new Map<string, StoredDrop>(),
    ordinary: reviewed.ordinary,
    replacedDictionaries: reviewed.replacedDictionaries,
    attempts: new Set(history.map((e) => e.attempt)),
    unfinished: (step: MigrationSteps[number]) =>
      checkUnfinished(root, id, [step], missingJobs).pipe(
        Effect.andThen(checkCopied(id, steps, step)),
        // The rows can have come after the plan. Then this is where the run stops.
        Effect.catchTag("InvalidMigration", (error) =>
          Effect.gen(function* () {
            const swap = pending.indexOf(step);
            const stop =
              approved.views?.stops.get(swap - 1) ??
              approved.views?.stops.get(swap);
            const outdated = stop
              ? yield* outdatedUntilLater(stop.kept, stop.expected).pipe(
                  Effect.orElseSucceed(() => ""),
                )
              : "";
            return yield* new InvalidMigration({
              path: error.path,
              reason: error.reason + outdated,
            });
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
    fresh: new Set(rebuildsIn(steps).map((r) => r.create.path)),
    own: (path: string) =>
      ownIdentity(root, steps, path).pipe(
        Effect.provideService(Path.Path, paths),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
    after: (step: MigrationSteps[number]) => checkLateWrites(id, steps, step),
  };
  if (copyStop && !now.length) return yield* new InvalidMigration(copyStop);
  if (token !== confirm)
    return yield* new InvalidMigration({
      path: "apply",
      reason: !token
        ? "No approval required. Remove --confirm and review migrate plan."
        : sensitive
          ? [...(approved.stored ?? new Map<string, StoredDrop>()).values()]
              .map(({ note }) => note + " ")
              .join("") +
            now
              .map(({ path }) => reviewed.security.get(path))
              .map((note) => (note?.changes ? note.text + " " : ""))
              .join("") +
            "Destructive or sensitive changes require current approval. Review migrate plan then use --confirm <token>."
          : "This token is not for the current plan. Review migrate plan again, then use --confirm <token>.",
    });
  // Check all descriptors before dispatch. Earlier DDL can invalidate a
  // verified job, so refresh its fingerprint at each migration boundary.
  yield* gate(root, id, steps, now);
  const completed: string[] = [];
  let start = 0;
  for (const [i, step] of now.entries()) {
    if (!waits(now, i)) continue;
    completed.push(...(yield* executePending(now.slice(start, i), live)));
    start = i;
    const applied = `${completed.length} statements applied. `;
    let blocker = yield* gate(root, id, steps, [step]);
    if (cluster && !blocker) {
      yield* cluster.ready(
        step,
        yield* filledBy(root, steps, step, cluster),
        `${applied}Backfill ${step.requires} is verified, but `,
      );
      // This server can have had older definitions until now.
      blocker = yield* gate(root, id, steps, [step]);
    }
    if (blocker) {
      const stop = approved.views?.stops.get(i);
      const outdated = stop
        ? yield* outdatedUntilLater(stop.kept, stop.expected)
        : "";
      return yield* new InvalidMigration({
        path: blocker.path,
        reason:
          applied +
          "Waiting for verified backfill. " +
          (blocker.reason ?? "Run clickbox backfill plan " + blocker.job) +
          outdated,
      });
    }
  }
  completed.push(...(yield* executePending(now.slice(start), live)));
  if (copyStop) {
    const stop = approved.views?.stops.get(now.length);
    return yield* new InvalidMigration({
      path: copyStop.path,
      reason:
        `${completed.length} statements applied. ${copyStop.reason}` +
        (stop ? yield* outdatedUntilLater(stop.kept, stop.expected) : ""),
    });
  }
  // IF NOT EXISTS keeps a view that somebody created after the last check, and
  // nothing else would report it.
  // A server that runs a lookup earlier than the replay can choose another type.
  const views =
    pending.some((step) => step.kind === "ordinaryView") ||
    steps.some((step) => step.kind === "dictionary");
  // An earlier run can have stopped right before this check.
  if (
    approved.views?.kept.size ||
    (pending.length && (id || sensitive || views))
  ) {
    // Compare the target as it is now with the schema validated before the
    // first statement. The inputs of that schema were read once.
    const result = yield* drift(
      steps,
      root,
      pending,
      history,
      approved.proposed,
    );
    // It can also be drift, but this says how to fix it.
    if (approved.views && approved.proposed)
      yield* checkAppliedViews(approved.views.kept, approved.proposed.expected);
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
  return yield* Effect.forEach(
    pending,
    (step) =>
      execute(step, live).pipe(
        Effect.tap(() => live?.after(step) ?? Effect.void),
      ),
    { concurrency: 1 },
  );
});

function makeMigrator(lock: Semaphore.Semaphore) {
  const run = <A, E, R>(
    root: string,
    operation: (
      steps: MigrationSteps,
      views: Map<string, ViewEdges> & Reviewed,
      id: string | undefined,
      project: Project,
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
        const external = yield* externalSteps(root);
        return yield* operation(steps, views, id, {
          steps,
          external,
          views,
        }).pipe(Effect.provide(MigrationJournal.clickhouse(id)));
      }),
    );
  return {
    report: (root: string, preview = false) =>
      run(root, (steps, views, id, project) => {
        const report = Effect.fnUntraced(function* (history: readonly Event[]) {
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
            history
              .filter(
                (e) => e.phase === "failed" && !e.attempt.startsWith(neverSent),
              )
              .map((e) => e.path),
          );
          const stated = statedBy(history);
          if (preview) yield* checkBaseline(pending);
          const copyStop = preview
            ? yield* waitingRebuild(root, id, steps, pending, history, false)
            : undefined;
          const now = pending.slice(0, copyStop?.index);
          const missingJobs = preview
            ? yield* jobsWithoutFiles(root, id, now)
            : [];
          const cluster = yield* ActiveCluster;
          // Whether apply gets as far as the approval. A first one also names the
          // replicas that this finds.
          let approvable = true;
          if (cluster && preview && pending.length) {
            approvable = false;
            // The command itself makes this check too, and warns.
            yield* cluster
              .check(pending[0]!.path)
              .pipe(Effect.timeout("8 seconds"), Effect.ignore);
            if (cluster.checked())
              yield* cluster.checkPlain(pending).pipe(
                Effect.tap(() => Effect.sync(() => (approvable = true))),
                warnStop("migrate apply"),
              );
            // The check of the command can have passed, a moment earlier.
            if (!approvable)
              yield* Console.error(
                "Clickbox: This plan shows no approval, because the check of the replicas and tables did not pass. Solve that, then run migrate plan again.",
              );
          }
          const approved = preview
            ? yield* preflight(
                root,
                steps,
                pending,
                views,
                id,
                history,
                true,
                missingJobs,
                now,
              )
            : undefined;
          const obstacle = preview
            ? yield* (
                (yield* ActiveCluster)?.obstacle(pending) ??
                Effect.succeed(undefined)
              )
            : undefined;
          if (obstacle)
            yield* Console.error(
              `Clickbox: ${obstacle.path}: migrate apply would stop. ${obstacle.reason}`,
            );
          if (preview)
            yield* (
              (yield* ActiveCluster)?.advise(steps, pending) ?? Effect.void
            );
          const viewWarnings =
            approved?.views?.warnings ?? new Map<string, string>();
          const applied = steps.length - pending.length;
          const older = preview
            ? yield* olderServer(
                pending.filter((s) => !views.absent.has(s.path)),
              )
            : new Map<string, string>();
          const waiting = new Set(pending.map((s) => s.path));
          const old = preview
            ? yield* reused(
                yield* additions(steps, views.absent, views.idle),
                pending,
                (path) => !waiting.has(path),
                yield* clearedLater(pending, views.absent, views.idle),
              )
            : new Map<string, string>();
          const hidden = preview ? yield* hiddenWarnings(steps) : [];
          const reads = preview
            ? yield* readsStored(pending)
            : new Map<string, string>();
          return {
            ...(blocked
              ? {
                  blocked: true,
                  path: blocked.path,
                  attempt: blocked.attempt,
                  ...(history.some(
                    (e) =>
                      e.attempt === blocked.attempt && e.phase === "confirmed",
                  )
                    ? { accepted: true }
                    : {}),
                }
              : {}),
            applied,
            // Only a sensitive plan needs its token. Any other can be pinned.
            confirmation:
              approvable && approved?.sensitive ? approved.token : undefined,
            token: approvable ? approved?.token : undefined,
            blocker: preview
              ? ((yield* gate(root, id, steps, now)) ??
                (copyStop && {
                  path: copyStop.path,
                  rebuild: copyStop.table,
                  reason: copyStop.reason,
                }))
              : undefined,
            pending: pending.length,
            jobsWithoutFiles: missingJobs.length ? missingJobs : undefined,
            changes: pending.map((s) => classify(s, views)),
            // About applied ones too: their objects compute with that text now.
            warnings: hidden.length ? hidden : undefined,
            statements: steps.map(({ path, kind, target, sql }, i) => {
              const { warnings, backfill } = review(steps[i]!, views);
              const stored = approved?.stored?.get(path);
              return {
                path,
                kind,
                warning:
                  [
                    // What to expect elsewhere does not matter if it is gone here.
                    ...(stored && !stored.table ? [] : warnings),
                    stored?.note,
                    reads.get(path),
                    old.get(path),
                    older.get(path),
                    viewWarnings.get(path),
                    approved?.others &&
                    ((kind === "dropDictionary" && !views.absent.has(path)) ||
                      views.replacedDictionaries.get(path)?.takes)
                      ? dropWarning(target, approved.others)
                      : undefined,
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
                ...(!preview && stated.has(path) ? { repaired: true } : {}),
                rejected:
                  !preview && i >= applied && rejected.has(path)
                    ? true
                    : undefined,
                backfill: i >= applied ? backfill : undefined,
              };
            }),
          };
        });
        return preview
          ? onCluster(project, id, forSwaps(steps, report))
          : Effect.flatMap(
              Effect.flatMap(MigrationJournal, (journal) =>
                readHistory(project, journal.read),
              ),
              report,
            );
      }),
    inspect: (root: string) => run(root, pendingSteps),
    apply: (root: string, confirm?: string) =>
      run(root, (steps, views, id, project) =>
        onCluster(
          project,
          id,
          Effect.andThen(
            finishAccepted(root, steps),
            forSwaps(steps, (history) =>
              applyLive(root, steps, views, history, id, confirm),
            ),
          ),
        ),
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
