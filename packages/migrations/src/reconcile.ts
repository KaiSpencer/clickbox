import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { dirname, resolve } from "node:path";
import {
  align,
  asShown,
  alignLive,
  tableIds,
  definitions,
  desiredDirectory,
  differences,
  liveDifferences,
  drift,
  fault,
  hash,
  inspectAgainst,
  inspectSchema,
  openReplay,
  expectedFrom,
  recordedIdentities,
  type Snapshot,
} from "./schema.ts";
import {
  declaredViews,
  invokerViews,
  keepSettings,
  readSettings,
  replacedBy,
  replacedIn,
  viewParts,
  withoutColumns,
} from "./definition.ts";
import { serverException } from "./attempt.ts";
import { checkStated, lastViews } from "./view-security.ts";
import {
  checkDefiners,
  checkDeployer,
  keepNamed,
  withClauseOf,
} from "./view-rights.ts";
import {
  additions,
  notReady,
  reused,
  unrecorded,
  waiting,
} from "./leftovers.ts";
import { isView, outdatedColumns } from "./catalog.ts";
import { changedViews, kindOf, readsOf, affectedReaders } from "./changes.ts";
import { readHistory } from "./cluster.ts";
import { mayReplace } from "./model.ts";
import { declarations } from "./facts.ts";
import { creationOrder, dictionaryOf, ordered } from "./order.ts";
import { placement } from "./rejection.ts";
import {
  checkReplacedTables,
  namesTarget,
  replacingViews,
} from "./live-views.ts";
import {
  externalSteps,
  load,
  projectId,
  createMigration,
  InvalidMigration,
  type MigrationSteps,
} from "./source.ts";
import { MigrationJournal, targetIdentity } from "./journal.ts";
import { validateDeployment, validateReplay } from "./validate.ts";
import { jobRequires, jobsRequiring, unfinishedJobs } from "./backfill.ts";
import { plan, type Event } from "./plan.ts";
import { adviseReplicas, checkReplicas } from "./replicas.ts";
import { refuseReplicatedLive } from "./replicated.ts";
import {
  ActiveCluster,
  isShared,
  onCluster,
  repair,
  warnStop,
} from "./cluster.ts";
import {
  asPlanned,
  createdUuid,
  atomicOnly,
  checkDictionaryDrop,
  checkReplacing,
  dropWarning,
  reviewDictionaries,
  liveDependencies,
  managedAfter,
  deploymentIdentity,
  rewriteState,
} from "./deploy.ts";
import {
  verifiedChanges,
  parseChanges,
  nameFaults,
  type Options,
  withKept,
} from "./generate.ts";
import { creates, objectOf, shownEngine, storedView } from "./objects.ts";
import { storedGone } from "./stored-drops.ts";

// Local replay cannot run some live settings, such as a storage policy or one
// from a newer server. Take those that the recorded definition lacks out of the
// base, to reset them separately. Generation handles every other setting.
const restorationBase = Effect.fn("Schema.restorationBase")(function* <R>(
  current: Snapshot,
  desired: Snapshot,
  // Whether local replay fails because it does not know a setting.
  unknown: (sql: string) => Effect.Effect<boolean, never, R>,
) {
  const resets: { target: string; sql: string }[] = [];
  const base: Snapshot[number][] = [];
  for (const table of current) {
    const recorded = desired.find((t) => t.name === table.name);
    if (
      !recorded ||
      recorded.sql === table.sql ||
      !table.engine.endsWith("MergeTree")
    ) {
      base.push(table);
      continue;
    }
    const kept = yield* readSettings(recorded.sql);
    const extra: string[] = [];
    for (const [name, { sql }] of yield* readSettings(table.sql))
      if (
        !kept.has(name) &&
        (placement.test(name) ||
          (yield* unknown(
            "CREATE TABLE " +
              table.name +
              " (id UInt8) ENGINE = MergeTree ORDER BY id SETTINGS " +
              sql,
          )))
      )
        extra.push(name);
    if (!extra.length) {
      base.push(table);
      continue;
    }
    if ([table.name, ...extra].some((name) => !/^[a-z_]\w*$/i.test(name)))
      return yield* fault(table.name, "Cannot safely reset table settings.");
    for (const key of extra)
      resets.push({
        target: table.name,
        sql: "ALTER TABLE " + table.name + " RESET SETTING " + key + ";",
      });
    base.push({
      ...table,
      sql: yield* keepSettings(table.sql, (e) => !extra.includes(e.name)),
    });
  }
  return { base, resets };
});

// The names in use, with the UUID of each dictionary. Nothing changes one in
// place, so its UUID also stands for the definition. Another object only matters
// if it takes the name.
const dictionaryIds = Effect.gen(function* () {
  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String, id: Schema.String })),
  )(
    yield* (yield* Database).rows(
      "SELECT name, if(engine='Dictionary', toString(uuid), '') AS id FROM system.tables WHERE database=currentDatabase()",
    ),
  );
  return new Map(rows.map((row) => [row.name, row.id]));
});

const engines = Schema.Array(
  Schema.Struct({ engine: Schema.String, uuid: Schema.String }),
);

const late = (step: { readonly kind?: string; readonly replace?: unknown }) =>
  step.kind === "dropView"
    ? " It would then drop whatever view has this name."
    : step.kind === "dropDictionary"
      ? " It would then drop whatever dictionary has this name."
      : step.kind === "dictionary" && step.replace
        ? " It would then replace whatever dictionary has this name."
        : "";

const several =
  "https://clickbox.dev/docs/drift#check-each-server-after-a-stop";

// Send statements that no journal records. Look at the target right before each
// one, and never send one twice.
const send = Effect.fn("Schema.send")(function* (
  action: string,
  statements: readonly (
    | MigrationSteps[number]
    | {
        readonly target: string;
        readonly sql: string;
        readonly kind?: undefined;
      }
  )[],
  // The UUIDs that were approved. A table that a view replaces has none.
  approved: Map<string, string>,
  actual: Snapshot,
  // The views that got a column list which no migration declares.
  listed: ReadonlySet<string>,
  // The statements that take something away from who uses a dictionary, and the
  // other dictionaries that were approved with them.
  drops: MigrationSteps,
  others: Effect.Success<ReturnType<typeof reviewDictionaries>>,
) {
  const db = yield* Database;
  const cluster = yield* ActiveCluster;
  const parsed = (all: typeof statements) =>
    all.filter((s): s is MigrationSteps[number] => s.kind !== undefined);
  const added = yield* additions(parsed(statements));
  for (const [i, step] of statements.entries()) {
    const { target, kind } = step;
    const sql = step.sql.trim();
    // A reset has no path.
    const statement = { path: action, ...step };
    const command = action.replace("-", " ");
    const stopped = (reason: string) =>
      fault(
        target,
        reason +
          (i
            ? ` Of ${statements.length} statements, the first ${i} ran${cluster ? " on every server" : ""}.`
            : cluster
              ? ` This was the first of ${statements.length} statements.`
              : "") +
          (i + 1 < statements.length ? " No later statement was sent." : ""),
      );
    const uuid = approved.get(target);
    const engine = actual.find((t) => t.name === target)?.engine;
    let version: string | undefined;
    const sender = yield* Effect.gen(function* () {
      if (cluster) {
        yield* cluster.check(action);
        if (step.kind !== undefined) yield* cluster.checkSources(step);
        const earlier = yield* cluster.arrived(statement, Date.now());
        if (earlier.is === "open")
          return yield* fault(
            target,
            "Not every replica has the earlier changes of this table yet.",
          );
        version = yield* cluster.versionBefore(statement);
      }
      if (step.kind === "ordinaryView") {
        yield* asPlanned(step, undefined);
        if (!listed.has(target)) return db;
        const outdated = yield* outdatedColumns(db, step.sql).pipe(
          Effect.mapError((error) =>
            fault(
              target,
              "Cannot check which columns the query of this view returns. " +
                error.message,
            ),
          ),
        );
        if (outdated) return yield* fault(target, outdated);
        return db;
      }
      if (step.kind === "dropView") {
        yield* asPlanned(
          step,
          uuid,
          engine === "View" ? "View" : "MaterializedView",
        );
        return db;
      }
      if (creates(step, "table", "materialized view")) {
        yield* asPlanned(step, undefined);
        return db;
      }
      if (step.kind === "dictionary" || step.kind === "dropDictionary") {
        // Something can use it since the preview. The target itself comes last.
        if (drops.some((s) => s.path === step.path))
          yield* checkDictionaryDrop(
            step,
            managedAfter(parsed(statements.slice(0, i)), actual),
            others,
          );
        yield* asPlanned(step, uuid, "Dictionary");
        return db;
      }
      // Without UUIDs, only the engine can tell two tables apart.
      const [found] = yield* Schema.decodeUnknownEffect(engines)(
        yield* db.rows(
          "SELECT engine, toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name={target:String}",
          { target },
        ),
      );
      if (
        (uuid !== undefined && found?.uuid !== uuid) ||
        (engine !== undefined && found?.engine !== engine)
      )
        return yield* fault(target, "It was replaced after the preview.");
      if (step.kind === undefined) return db;
      const reason = yield* notReady(target, unrecorded(added.get(step.path)));
      if (reason) return yield* fault(target, reason);
      const waits = yield* waiting(step);
      if (waits.refused !== undefined)
        return yield* fault(target, waits.refused);
      return waits.db;
    }).pipe(
      Effect.mapError((error) =>
        stopped(
          (error._tag === "InvalidMigration"
            ? error.reason
            : "Cannot check what has this name. " + error.message) +
            ` This statement was not sent: ${sql} Preview ${command} again.`,
        ),
      ),
    );
    // With the version, `outcome` finds the mutation of this statement.
    const id = [crypto.randomUUID(), version].filter(Boolean).join(":");
    const position = cluster && (yield* cluster.position);
    const sent = yield* Effect.result(sender.command(sql, id));
    const error = sent._tag === "Failure" ? sent.failure : undefined;
    if (cluster) {
      const found = yield* cluster.outcome(statement, id, error, position);
      const ask = `Its query ID is ${id}. See ${several} for how to check each server. Then see what the target has with schema diff before you preview ${command} again.`;
      if (found.is === "refused")
        return yield* stopped(
          `ClickHouse refused this statement${error?.reason ? ` (${error.reason})` : ""}, and no server ran it: ${sql} Correct the cause, then preview ${command} again.`,
        );
      // Its mutation is gone. No attempt exists that somebody could resolve.
      if (found.is === "open" && found.next)
        return yield* stopped(
          `${found.reason} So this change is not proven, although schema diff can show no difference: ${sql} Do not send it again. ${repair} says what to check on each replica.`,
        );
      if (found.is === "open")
        return yield* stopped(
          `${found.reason} Clickbox does not send this statement again, and you do not need to: ${sql} ${ask}`,
        );
      if (found.is !== "done")
        return yield* stopped(
          `Nothing shows what became of this statement. It may have run, or may still run later: ${sql} Clickbox does not send it again. Do not run it or ${command} until you know that it has ended on every server.${late(step)} ${ask}`,
        );
    } else if (error)
      return yield* stopped(
        serverException(error)
          ? `ClickHouse answered with an error (${error.reason}): ${sql} Part of the statement can have run. See what the target has with schema diff before you preview ${command} again.`
          : `The response was lost, so this statement may have run, or may still run later: ${sql} Clickbox does not send it again. Do not run it or ${command} until you know that it has ended. Its query ID is ${id}. Look for it in system.processes, and then in system.query_log on the server that ran it. If neither has it, the request may still arrive.${late(step)} Then see what the target has with schema diff.`,
      );
    // Before anything else is sent, look at who runs the view now.
    if (step.kind === "ordinaryView")
      yield* createdUuid(target, target, "View", sql).pipe(
        Effect.mapError((error) =>
          fault(
            target,
            `${error._tag === "InvalidMigration" ? error.reason : "Clickbox could not check the view after this statement. " + error.message} Of ${statements.length} statements, the first ${i + 1} ran${cluster ? " on every server" : ""}.`,
          ),
        ),
      );
    if (/^drop(View|Table|Dictionary)$/.test(kind ?? ""))
      approved.delete(target);
    if (kind === "renameTable" && uuid !== undefined) {
      approved.delete(target);
      approved.set(step.to, uuid);
    }
  }
});

// The ordinary views that a definition without columns cannot reproduce. Go
// through them in order, because a view can read another one by position.
const neededColumns = Effect.fn("Schema.neededColumns")(function* (
  desired: Snapshot,
  replayAt: Effect.Success<ReturnType<typeof openReplay>>["at"],
) {
  const objects = yield* creationOrder(
    desired.filter((t) => objectOf(t.engine) !== "materialized view"),
    ordered,
  );
  const steps = yield* Effect.scoped(parseChanges(objects.map((t) => t.sql)));
  const needed = new Set<string>();
  const base: MigrationSteps[number][] = [];
  for (const step of steps) {
    if (step.kind !== "ordinaryView") {
      base.push(step);
      continue;
    }
    const inferred = { ...step, sql: yield* withoutColumns(step.sql.trim()) };
    const columns = (state: Snapshot) =>
      JSON.stringify(state.find((t) => t.name === step.target)?.columns);
    const same = yield* replayAt([...base, inferred]).pipe(
      Effect.map((state) => columns(state) === columns(desired)),
      Effect.catchIf(
        (error) => error instanceof InvalidMigration,
        () => Effect.succeed(false),
      ),
    );
    if (!same) needed.add(step.target);
    base.push(same ? inferred : step);
  }
  return needed;
});

export const reconcile = Effect.fn("Schema.reconcile")(function* (
  root: string,
  action: string,
  options: Options,
  confirm?: string,
) {
  const id = yield* projectId(root);
  if (!id)
    return yield* fault(root, "Initialize a project before reconciling.");
  const steps = yield* load(root);
  const project = { steps, external: yield* externalSteps(root) };
  const reconciled = Effect.scoped(
    reconcileLive(root, id, steps, action, options, confirm),
  );
  const together = Effect.fnUntraced(function* (all: typeof project) {
    const views = yield* validateDeployment(steps);
    return yield* onCluster({ ...all, views }, id, reconciled);
  });
  // Also once the last one is dropped, because the history stays shared.
  if (yield* isShared(project)) return yield* together(project);
  if (action === "schema-push") {
    // The first replicated table can come from schema/. An error in there is
    // reported once these definitions are needed.
    const wanted = yield* Effect.option(
      Effect.flatMap(desiredDirectory(root), definitions),
    );
    const all = {
      ...project,
      steps: [...steps, ...(wanted._tag === "Some" ? wanted.value : [])],
    };
    if (yield* isShared(all)) return yield* together(all);
  }
  return yield* reconciled;
});
const reconcileLive = Effect.fn("Schema.reconcileLive")(function* (
  root: string,
  id: string,
  steps: MigrationSteps,
  action: string,
  options: Options,
  confirm?: string,
) {
  const command = action.replace("-", " ");
  const cluster = yield* ActiveCluster;
  const shared = !!cluster;
  const hold = cluster?.hold(action);
  const unchanged = hold && confirm ? yield* hold : Effect.void;
  // Whether this preview can be wrong, or no approval of it could work.
  let stops = false as boolean;
  const trusted = <A, E extends object, R>(check: Effect.Effect<A, E, R>) => {
    stops = true;
    return check.pipe(
      Effect.tap(() => Effect.sync(() => (stops = false))),
      warnStop(command + " --confirm"),
    );
  };
  if (hold && !confirm) yield* trusted(hold);
  if (!cluster)
    yield* (confirm ? checkReplicas : adviseReplicas)({ project: true });
  const db = yield* Database;
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  // Right after the last look at the replicas. With several servers, an error does
  // not show whether the row is there. `undo` is for one that was not sent.
  const append = (event: Event, next: string, undo = "") => {
    const notSent = <E>(error: E) =>
      (shared || undo) && error instanceof InvalidMigration
        ? fault(action, `${error.reason} Nothing was recorded.${undo}`)
        : error;
    return Effect.andThen(
      Effect.mapError(unchanged, (error) =>
        error instanceof InvalidMigration
          ? notSent(error)
          : fault(
              action,
              `Clickbox could not check the replicas again${error._tag === "DatabaseError" && error.reason ? ` (${error.reason})` : ""}. Nothing was recorded.${undo}`,
            ),
      ),
      Effect.mapError(journal.append(event), (error) =>
        shared && error._tag === "DatabaseError"
          ? fault(
              event.path,
              `Not every replica confirmed this in the history, so it may be there or still arrive. Clickbox does not write it again. ${next} ${error.message}`,
            )
          : undo && !(error instanceof InvalidMigration)
            ? fault(
                event.path,
                `ClickHouse did not confirm this in the history, so it may be there or still arrive${error._tag === "DatabaseError" && error.reason ? ` (${error.reason})` : ""}. Clickbox does not write it again. ${next}`,
              )
            : notSent(error),
      ),
    );
  };
  const events = yield* journal.read;
  const pending = yield* Effect.fromResult(plan(steps, events));
  if (pending.length)
    return yield* fault(
      root,
      "Finish or set aside pending migrations before reconciliation.",
    );
  const replay = yield* openReplay(root);
  const known = yield* expectedFrom(replay, steps);
  const observed = yield* drift(steps, root, [], events, known);
  // From the same read as the definitions.
  const seen = new Map(
    observed.actual.map((t) => [
      t.name,
      t.engine === "Dictionary" ? observed.identities.get(t.name) : "",
    ]),
  );
  for (const { name } of observed.changes) {
    const [recorded, found] = [observed.expected, observed.actual].map(
      (tables) => tables.find((t) => t.name === name),
    );
    if (![recorded, found].some((t) => t?.engine === "Dictionary")) continue;
    if (recorded && found && recorded.engine !== found.engine)
      return yield* fault(
        name,
        `Your migrations define ${kindOf(recorded.engine)} with this name, but the target has ${kindOf(found.engine)}. Find out who created it before you change anything.`,
      );
    if (!found) continue;
    const definition = yield* dictionaryOf(found.sql);
    const source = observed.actual.find((t) => t.name === definition?.table);
    const columns = new Set(source?.columns.map(([column]) => column));
    // Its text is not here if it can hold a password: see shownDictionary.
    const problem = !definition
      ? "has inline credentials, or something else that Clickbox does not support, so Clickbox neither shows, records nor replaces it"
      : action !== "schema-accept" &&
          definition.table !== undefined &&
          !definition.columns.every((column) => columns.has(column))
        ? "reads a table that your migrations do not have, or a column that its table does not have, so Clickbox cannot check its replacement"
        : undefined;
    if (problem)
      return yield* fault(
        name,
        `The dictionary on the target ${problem}. ` +
          (action === "schema-accept"
            ? "To keep it, put its address and credentials in a named collection on the server, create it again with that collection, and run this again."
            : "If nobody needs it, replace it yourself with the one from your migrations, and run this again:\n" +
              recorded!.sql.replace(/^CREATE/, "CREATE OR REPLACE")),
      );
  }
  const { expected } = observed;
  let actual: Snapshot = observed.actual;
  // Before a replacement is accepted, which records only its identity.
  yield* refuseReplicatedLive(actual, shared);
  const accept = action === "schema-accept";
  const refreshed = new Set((yield* replacedIn(actual)).values());
  // Accepting a view that replaces its table also accepts its refreshes.
  const replacements = observed.replacements.filter(
    (r) => !(accept && refreshed.has(r.name)),
  );
  const push = action === "schema-push";
  if (!push && options.renameTable?.length)
    return yield* fault(
      action,
      "Cannot prove the identity of a live rename. Restore the original table name and use migrate generate --rename-table.",
    );
  if (
    !accept &&
    expected.some(
      (t) =>
        !isView(t.engine) &&
        t.engine !== "Dictionary" &&
        !actual.some((o) => o.name === t.name),
    )
  )
    return yield* fault(
      action,
      "Missing managed table. Check for out-of-band renames or restore the original data before reconciliation.",
    );
  // Each refresh would replace the table again, so there is no identity to keep.
  for (const [table, view] of yield* replacingViews(
    replacements.map((r) => r.name),
  ))
    return yield* fault(
      table,
      `View ${view} replaces this table on every refresh. Drop that view, then verify the data and use schema accept.`,
    );
  // A replacement can have identical DDL and entirely different data.
  // Acknowledge it separately, without inventing a portable migration.
  if (replacements.length) {
    if (!accept)
      return yield* fault(
        action,
        (confirm ? "Stale approval. " : "") +
          "Replaced managed table. Verify its data and use schema accept before reconciliation.",
      );
    const last = steps.at(-1)!;
    const revision =
      1 +
      events.filter((e) => e.path === last.path && e.phase === "identity")
        .length;
    const target = yield* targetIdentity(id);
    const token = hash([
      action,
      id,
      target,
      steps.map((s) => s.digest),
      revision,
      replacements,
      actual,
    ]).slice(0, 20);
    if (confirm && confirm !== token)
      return yield* fault(action, "Stale approval. Preview again.");
    const risks = replacements.map(
      (r) =>
        r.name +
        " was replaced (" +
        r.before +
        " → " +
        r.after +
        "). Verify the data. Only the new identity will be accepted. Review remaining schema drift separately.",
    );
    if (cluster) yield* cluster.advise(steps, []);
    if (confirm) {
      yield* append(
        {
          path: last.path,
          digest: last.digest,
          phase: "identity",
          attempt: revision + ":" + crypto.randomUUID(),
          table_ids: JSON.stringify(replacements.map((r) => [r.name, r.after])),
        },
        "Check the replicas of the journal. Then run schema diff on each server: once none of them shows this table as replaced, it is recorded.",
      );
    }
    return {
      sql: [],
      risks,
      changes: replacements,
      confirmation: confirm ? null : token,
      identitiesAccepted: !!confirm,
    };
  }
  const source = push
    ? yield* withKept(
        yield* definitions(yield* desiredDirectory(root)),
        steps,
        expected,
        options,
      )
    : steps;
  let desired = push ? yield* replay.at(source) : accept ? actual : expected;
  yield* refuseReplicatedLive(desired, shared);
  if (push) {
    const live = yield* inspectSchema(new Set(desired.map((t) => t.name)));
    for (const t of live)
      if (!actual.some((o) => o.name === t.name))
        return yield* fault(
          t.name,
          "Existing unmanaged object. Adopt explicitly before changing it.",
        );
    // The live state may already match the desired definitions.
    // Compare ordinary views as they are: drift gave them the recorded types.
    const before = actual;
    // The same for who runs a materialized view: where the migrations leave that
    // open, drift took the name out, and schema/ can have it.
    actual = yield* alignLive(
      db,
      desired,
      source,
      yield* Effect.forEach(actual, (t) => {
        const found = live.find((l) => l.name === t.name);
        return !found || objectOf(t.engine) === "table"
          ? Effect.succeed(t)
          : t.engine === "View"
            ? Effect.succeed(found)
            : withClauseOf(t, found);
      }),
    );
    actual = yield* keepNamed(before, actual);
  }
  // Plan with what the server shows, so that a hidden key alone changes nothing.
  // A view or dictionary with another change is created again as a whole, which
  // needs the key from the migrations.
  const formerly = new Map([
    ...(options.renameTable ?? []).map((hint) => {
      const [from = "", to = ""] = hint.split("=");
      return [to, from] as const;
    }),
    ...(options.rename ?? []).map((hint) => {
      const [, table, from = "", other = ""] =
        /^([^.]*)\.([^=]*)=(.*)$/.exec(hint) ?? [];
      // The new name can also have the table in front.
      const to = other.replace(table + ".", "");
      // Only accept compares the old definition with what the server has now.
      return accept
        ? ([table + "." + from, to] as const)
        : ([table + "." + to, from] as const);
    }),
  ]);
  const planned = (declared: Snapshot) =>
    Effect.map(asShown(declared, actual, formerly), (shown) =>
      shown.map((t, i) =>
        objectOf(t.engine) === "table" ||
        t.sql === actual.find(({ name }) => name === t.name)?.sql
          ? t
          : declared[i]!,
      ),
    );
  if (!accept) desired = yield* planned(desired);
  const taken = new Map<string, string>();
  for (const { name } of differences(expected, actual)) {
    const wanted = expected.find((t) => t.name === name)?.engine;
    const live = actual.find((t) => t.name === name);
    if (
      wanted === live?.engine ||
      (wanted !== "View" && live?.engine !== "View")
    )
      continue;
    // Nothing deletes it: restore and push create the view again.
    if (wanted === "View" && !live) continue;
    const problem = `Your migrations define a ${wanted === "View" ? "view" : shownEngine(wanted ?? "missing object")} with this name, but the target has a ${shownEngine(live?.engine ?? "missing object")}. Find out who created it before you change anything. Do not run CREATE OR REPLACE VIEW, because it deletes a table with its rows.`;
    // An earlier push may have made it. The plan must leave it alone, see below.
    if (push && live && desired.find((t) => t.name === name)?.sql === live.sql)
      taken.set(name, problem);
    else return yield* fault(name, problem);
  }
  // Refuse to create a view that cannot write. Leave existing ones alone.
  if (!accept)
    yield* replay.checked(
      source,
      source.filter(
        (s) =>
          (creates(s, "materialized view") ||
            /^modify(Query|Refresh)$/.test(s.kind)) &&
          desired.find((t) => t.name === s.target)?.sql !==
            actual.find((t) => t.name === s.target)?.sql,
      ),
      [],
    );
  const current = accept ? yield* planned(expected) : actual;
  const { base: normalized, resets } =
    accept || push
      ? { base: actual, resets: [] }
      : yield* restorationBase(actual, desired, (sql) =>
          Effect.scoped(parseChanges([sql])).pipe(
            Effect.flatMap((steps) => replay.at(steps)),
            Effect.match({
              onFailure: (error) => String(error).includes("(unknown setting"),
              onSuccess: () => false,
            }),
          ),
        );
  // Only a migration may delete the rows of such a view.
  for (const { name, engine } of accept ? [] : actual)
    if (engine === storedView && !desired.some((t) => t.name === name))
      return yield* fault(
        name,
        `This materialized view keeps its own rows, so ${action.replace("-", " ")} does not drop it. Use migrate generate --drop-view ${name}.`,
      );
  // Accepting that one is gone records that its rows are, too.
  const recorded = accept
    ? yield* recordedIdentities(steps, events)
    : new Map<string, string>();
  const stillGone = Effect.gen(function* () {
    for (const { name, engine } of accept ? expected : []) {
      if (engine !== storedView || actual.some((t) => t.name === name))
        continue;
      // This looks at one server. Every other one had rows of its own.
      if (shared)
        return yield* fault(
          name,
          `This materialized view kept its own rows on each server. schema accept looks at one server only, so it does not record that the view is gone from a project with replicated tables. Use migrate generate --drop-view ${name}, then migrate apply. It checks that every replica has run the drop, and records it without running it again.`,
        );
      const view = recorded.get(name);
      if (!view)
        return yield* fault(name, "Your migrations did not record this view.");
      yield* storedGone(name, name, view);
    }
  });
  yield* stillGone;
  // A replaced view is dropped before any edits. Verify from the state
  // immediately after that drop, without executing the old query locally.
  const rebuilt = new Set(
    current
      .filter(
        (t) =>
          !accept &&
          !push &&
          objectOf(t.engine) === "materialized view" &&
          desired.some(
            (d) =>
              d.name === t.name &&
              objectOf(d.engine) === "materialized view" &&
              d.sql !== t.sql,
          ),
      )
      .map((t) => t.name),
  );
  // Dropping a view with its own inner table would also drop its data.
  // The parser can be older than the server, so the clauses must agree too.
  for (const view of current) {
    if (!rebuilt.has(view.name)) continue;
    const parsed = yield* Effect.option(parseSql(view.sql));
    if (
      !(yield* viewParts(view.sql)) ||
      (parsed._tag === "Some" && !namesTarget(parsed.value))
    )
      return yield* fault(
        view.name,
        "Refusing to replace a materialized view without an explicit TO table, because its rows would be lost. Undo the change on the target.",
      );
  }
  // CREATE OR REPLACE VIEW could delete a table that takes the name, now or when
  // a lost request arrives late. DROP VIEW cannot delete a table, and CREATE VIEW
  // replaces nothing.
  const recreated = accept
    ? new Set<string>()
    : yield* changedViews(normalized, desired);
  const replaced = new Set([...rebuilt, ...recreated]);
  const live = yield* creationOrder(
    (accept ? current : normalized).filter((t) => !replaced.has(t.name)),
    ordered,
  );
  // Faults in a live definition name the object, not the temporary file.
  const named = nameFaults(
    "live.sql",
    live.map((t) => t.name),
  );
  const base = accept
    ? steps
    : live.length
      ? yield* named(
          Effect.scoped(
            parseChanges(
              live.map((t) => t.sql),
              "live.sql",
            ),
          ),
        )
      : [];
  if (push) {
    const lost = yield* checkStated(source, [...actual, ...lastViews(steps)]);
    if (lost) return yield* fault(lost.path, lost.reason);
  }
  const declared = accept ? new Set<string>() : yield* declaredViews(source);
  const stated = accept ? new Set<string>() : yield* invokerViews(source);
  // Other targets need these views again, even if their definitions are the same.
  const restated = accept
    ? yield* affectedReaders(current, desired)
    : new Set<string>();
  const attempt = (declaredViews: ReadonlySet<string>) =>
    named(
      verifiedChanges(
        base,
        accept ? current : normalized,
        desired,
        {
          ...options,
          preview: true,
          // The base has no such view, so nothing can change it.
          ...(rebuilt.size && { views: "replace" as const }),
          recreatedViews: recreated,
          invokerViews: stated,
          restatedViews: restated,
          declaredViews,
        },
        replay.at,
        accept
          ? "Clickbox cannot accept this change. Undo it on the target yourself."
          : `Change this object on the target yourself, with the SQL from your ${push ? "schema/" : "migrations"}.`,
        replaced,
      ),
    );
  // The target gives a view without a column list the right types itself. Only a
  // view that is older than a column of its table cannot be written like that.
  const views = desired.filter((t) => t.engine === "View").map((t) => t.name);
  let listed = new Set<string>();
  const verified = yield* attempt(declared).pipe(
    Effect.catchIf(
      (error) => !push && views.length > 0 && error instanceof InvalidMigration,
      () =>
        Effect.gen(function* () {
          const needed = yield* neededColumns(desired, replay.at);
          listed = new Set([...needed].filter((name) => !declared.has(name)));
          return yield* attempt(new Set([...declared, ...needed]));
        }),
    ),
  );
  const changing = new Set(verified.changes.map((change) => change.target));
  // A change to another object can replace a view that has the right definition.
  for (const [name, problem] of taken)
    if (changing.has(name)) return yield* fault(name, problem);
  const affected = new Set(
    verified.changes.flatMap(({ kind, target }) =>
      kind === "ordinaryView" ? [target] : [],
    ),
  );
  if (accept && views.length) {
    // A view keeps its types when something that it reads gets others. Local
    // replay cannot always tell, so look at every reader of what is recorded.
    for (const { name, columns } of desired)
      if (
        JSON.stringify(columns) !==
        JSON.stringify(expected.find((t) => t.name === name)?.columns)
      )
        affected.add(name);
    // Drift gave the unchanged ones the recorded types. Use the real ones.
    const frozen = yield* inspectSchema(new Set(views));
    for (const view of yield* creationOrder(
      desired.filter((t) => t.engine === "View"),
      ordered,
    )) {
      if (
        !affected.has(view.name) &&
        ![...(yield* readsOf(view)).tables].some((name) => affected.has(name))
      )
        continue;
      affected.add(view.name);
      const { sql } = frozen.find((t) => t.name === view.name) ?? view;
      const outdated = yield* outdatedColumns(db, sql);
      if (outdated)
        return yield* fault(
          view.name,
          outdated +
            " Create the view again on the target without a column list, then accept it.",
        );
    }
  }
  for (const target of accept ? [] : affected) {
    if (!listed.has(target)) continue;
    const view = desired.find((t) => t.name === target)!;
    // What it reads is not in its final state yet. Look again before creating it.
    if ([...(yield* readsOf(view)).tables].some((name) => changing.has(name)))
      continue;
    const outdated = yield* outdatedColumns(db, view.sql);
    if (outdated)
      return yield* fault(
        target,
        outdated +
          " Restore cannot create it safely. Write a migration that replaces the view.",
      );
  }
  // Such a setting may decide what a TTL deletes, so neither order is safe.
  const expires = new Set<string>();
  if (resets.length)
    for (const { kind, target, sql } of verified.changes)
      if (
        kind.endsWith("TTL") ||
        (kind === "addColumn" &&
          declarations(yield* parseSql(sql)).some((column) => column.ttl))
      )
        expires.add(target);
  for (const { target, sql } of resets)
    if (expires.has(target))
      return yield* fault(
        target,
        "Cannot restore a TTL together with a setting that local replay does not support. Review and run this first: " +
          sql,
      );
  const result = {
    ...verified,
    // First, so that nothing has changed yet if the server refuses one.
    sql: [...resets.map((reset) => reset.sql), ...verified.sql],
    changes: [
      ...resets.map((reset) => ({
        ...reset,
        kind: "resetSetting",
        compatibility: "behavioral",
        dataImpact: "none",
        approval: true,
        before: actual.find((t) => t.name === reset.target)?.sql,
        after: desired.find((t) => t.name === reset.target)?.sql,
      })),
      ...verified.changes,
    ],
  };
  if (result.rewrite) {
    if (!accept)
      return yield* fault(
        action,
        "Use a journaled migration for type rewrites.",
      );
    // Accepting records a widening that already happened. Require every
    // part to store the new type, so no rewrite is left unobserved.
    for (const step of yield* Effect.scoped(parseChanges(result.sql)))
      if (
        step.kind === "modifyColumn" &&
        step.dataType &&
        (yield* rewriteState(step.target, step.column, step.dataType, "")) !==
          "done"
      )
        return yield* fault(
          step.target + "." + step.column,
          "The live type change is still being rewritten or has failed. Wait for mutations to finish, then inspect system.mutations.",
        );
  }
  // Resets run before anything else, also before a managed view is dropped.
  for (const [table, view] of yield* replacingViews(
    resets.map((reset) => reset.target),
  ))
    return yield* fault(
      table,
      `View ${view} replaces this table on every refresh, which can undo this change. Review and drop that view first.`,
    );
  let drops: MigrationSteps = [];
  let others: Effect.Success<ReturnType<typeof reviewDictionaries>>;
  if (cluster && !verified.sql.length) yield* cluster.advise(steps, []);
  if (verified.sql.length) {
    const parsed = yield* Effect.scoped(parseChanges(verified.sql));
    yield* Effect.gen(function* () {
      yield* atomicOnly(parsed);
      yield* checkReplacedTables(parsed, actual);
      if (cluster) {
        // For accept, or the next command would refuse the migration.
        const all = [...base, ...parsed];
        yield* cluster.extend(all, yield* validateDeployment(all));
        const stop = accept ? undefined : yield* cluster.obstacle(parsed);
        if (stop && confirm) return yield* fault(stop.path, stop.reason);
        if (stop)
          yield* Console.error(
            `Clickbox: ${command} --confirm would stop. ${stop.reason}`,
          );
        if (accept) yield* cluster.advise(all, []);
        else if (confirm) yield* cluster.start(parsed);
        else {
          const later = command + " --confirm";
          // Otherwise the first check has already said what is wrong.
          if (!stops) yield* trusted(cluster.checkPlain(parsed));
          else if (cluster.replicas())
            yield* cluster.checkPlain(parsed).pipe(warnStop(later));
          yield* cluster.advise(all, parsed, later);
        }
      }
      if (accept) return;
      yield* checkDefiners(parsed);
      if (confirm) yield* checkDeployer(parsed);
      yield* checkReplacing(parsed.find(mayReplace));
      const { replacedDictionaries } = yield* validateReplay([
        ...base,
        ...parsed,
      ]);
      drops = parsed.filter(
        (s) =>
          s.kind === "dropDictionary" ||
          replacedDictionaries.get(s.path)?.takes,
      );
      others = yield* reviewDictionaries(drops, actual);
      yield* liveDependencies(
        parsed,
        actual,
        new Set(drops.map((s) => s.path)),
      );
    }).pipe(
      nameFaults(
        "migration.sql",
        parsed.map((s) => s.target),
      ),
    );
  }
  for (const reset of resets)
    result.risks.push(
      reset.target + ": resetting a table setting restores the server default.",
    );
  for (const { target } of drops) {
    const warning = others && dropWarning(target, others);
    if (warning) result.risks.push(`${target}: ${warning}`);
  }
  const identity = yield* deploymentIdentity(id, actual, refreshed);
  const identities = identity.objects.filter(
    Schema.is(Schema.Struct({ name: Schema.String, uuid: Schema.String })),
  );
  // The definitions are from before that, so these have to be the same objects.
  const sameDictionaries = Effect.fnUntraced(function* (rest: string) {
    const now = yield* dictionaryIds;
    for (const { name } of [...observed.changes, ...actual])
      if (now.get(name) !== seen.get(name))
        return yield* fault(
          name,
          "This object was replaced, created or dropped while Clickbox read it. " +
            rest,
        );
  });
  yield* sameDictionaries("Preview again.");
  const token = hash([
    action,
    // Without a journal, this would name the server that answered.
    cluster && !accept && !events.length
      ? { ...identity, identity: undefined }
      : identity,
    id,
    steps.map((s) => s.digest),
    current,
    desired,
    result,
    ...(others ? [others] : []),
    // Every replica runs the statements, so this names them and the database.
    // Confirming needs a check that passed, so "unknown" never matches.
    ...(cluster && !accept ? [cluster.checked() ?? "unknown"] : []),
  ]).slice(0, 20);
  if (confirm && confirm !== token)
    return yield* fault(action, "Stale approval. Preview again.");
  // After the token, because a table can get rows in between.
  if (!accept && verified.sql.length) {
    const parsed = yield* Effect.scoped(parseChanges(verified.sql));
    const history = new Set(steps.map((s) => s.path));
    const { absent, idle } = yield* validateReplay(steps);
    result.risks.push(
      ...(yield* reused(
        yield* additions([...steps, ...parsed], absent, idle),
        parsed,
        (path) => history.has(path),
      )).values(),
    );
  }
  if (!confirm || !result.sql.length) {
    // Also without changes, because an old definition can hide them.
    const blocked = !accept && stops;
    return {
      ...result,
      ...(blocked && { blocked }),
      confirmation: result.sql.length && !blocked ? token : null,
    };
  }
  if (result.destructive && !options.destructive)
    return yield* fault(
      action,
      "Also pass --allow-destructive after reviewing risks.",
    );
  if (accept) {
    yield* sameDictionaries("Nothing was written. Preview again.");
    yield* unchanged;
    // Before the file, which nothing would use if this fails. A shared project has
    // its history already. Even IF NOT EXISTS would move the end of the DDL log, if
    // the journal is in this database.
    if (!shared) yield* journal.prepare;
    const path = yield* createMigration(
      root,
      "accept_drift",
      result.sql.join("\n\n") + "\n",
    );
    const remove = `Delete ${dirname(path)}`;
    const { appended, step, ids } = yield* Effect.gen(function* () {
      const latest = yield* load(root);
      const appended = latest.slice(steps.length);
      const step = appended[0]!;
      if (
        appended.length !== result.sql.length ||
        appended.some(
          (s, i) => s.sql.trim() !== result.sql[i] || s.digest !== step.digest,
        ) ||
        differences(
          desired,
          yield* align(
            desired,
            yield* asShown(yield* replay.at(latest), desired),
            latest,
            "second",
          ),
        ).length
      )
        return yield* fault(path, "History changed during reconciliation.");
      // Without its view, a table keeps the UUID that was approved here.
      const still = new Set(replacedBy(latest).values());
      const released = [...replacedBy(steps).values()].filter(
        (table) => !still.has(table),
      );
      const ids = tableIds(
        identities.filter((row) => released.includes(row.name)),
      );
      yield* sameDictionaries("");
      yield* stillGone;
      return { appended, step, ids };
    }).pipe(
      // Nothing uses the file yet, so say what to do with it.
      Effect.mapError((error) => {
        const known = error._tag === "InvalidMigration";
        const reason = known
          ? error.reason.trim()
          : `Clickbox could not check this migration and the target again${error._tag === "DatabaseError" && error.reason ? ` (${error.reason})` : ""}.`;
        return fault(
          known ? error.path : path,
          `${reason} Nothing was recorded. ${remove} and preview again.`,
        );
      }),
    );
    yield* append(
      {
        ...(ids !== "[]" && { table_ids: ids }),
        path: appended.length === 1 ? step.path : step.path.split("/")[0]!,
        phase: "accepted",
        digest: step.digest,
        attempt: crypto.randomUUID(),
      },
      `Keep ${path}, and do not run migrate apply yet. ${shared ? "Check the replicas of the journal, then look" : "Look"} at migrate status: once it lists the migration as applied, it is recorded.`,
      ` ${remove} first.`,
    );
    return {
      ...result,
      path,
      guidance:
        "Update the definition in schema/ for " +
        [...new Set(appended.map((s) => s.target))].join(", ") +
        " to match this migration before generating further changes.",
      confirmation: null,
    };
  }
  yield* Effect.mapError(unchanged, (error) =>
    error._tag === "InvalidMigration"
      ? fault(action, error.reason + " Nothing was sent.")
      : error,
  );
  yield* send(
    action,
    [
      ...resets,
      ...(verified.sql.length
        ? yield* Effect.scoped(parseChanges(verified.sql))
        : []),
    ],
    new Map(identities.map((row) => [row.name, row.uuid])),
    actual,
    listed,
    drops,
    others,
  );
  const managed = new Set([...current, ...desired].map((t) => t.name));
  if (
    (yield* liveDifferences(
      desired,
      yield* inspectAgainst(desired, source, managed),
    )).length
  )
    return yield* fault(
      action,
      "Target verification failed. Inspect schema diff before retrying.",
    );
  return { ...result, confirmation: null };
}, Effect.scoped);

export const rebase = Effect.fn("Migration.rebase")(function* (
  root: string,
  name: string,
  confirm?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const id = yield* projectId(root);
  if (!id || !/^\d{14}_[a-z0-9_]+$/.test(name))
    return yield* fault(
      root,
      "Provide the unpublished migration directory name and project ID.",
    );
  const all = yield* load(root);
  const unpublished = all.filter((s) => s.path.startsWith(name + "/"));
  const rest = all.filter((s) => !s.path.startsWith(name + "/"));
  const [{ requires } = {}] = unpublished;
  const writes = unpublished.some((s) => s.kind === "insert");
  if (!unpublished.length || (writes && !requires))
    return yield* fault(
      name,
      "Expected an existing schema-only migration. Data writes cannot be reordered.",
    );
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const history = yield* readHistory(
    { steps: all, external: yield* externalSteps(root) },
    journal.read,
  );
  const pending = yield* Effect.fromResult(plan(rest, history));
  const applied = rest.at(-pending.length - 1);
  if (!history.length || !applied)
    return yield* fault(
      name,
      "Use a trusted target with the entire remaining history applied after the unpublished migration.",
    );
  const directory = (step: { path: string }) => step.path.split("/")[0]!;
  // A schema change to its tables strands a job that has started.
  const finish =
    " Nothing was changed. Finish every backfill that has started before you apply anything.";
  if (name > directory(applied))
    return yield* fault(name, "This migration is already in order." + finish);
  // Its job could then run after every applied migration. Nothing here can prove
  // that it still works there: names can be hidden in functions and views, and
  // analyzing the SQL can read the target.
  if (requires)
    return yield* fault(
      name,
      (writes
        ? "It writes rows, which rebase never reorders, and waits for backfill "
        : "It waits for backfill ") +
        requires +
        ". After a rebase, a new database could run that backfill after " +
        directory(applied) +
        ", and rebase cannot check that it still works there." +
        finish +
        " See https://clickbox.dev/docs/recovery#move-a-migration-that-waits-for-a-backfill for the steps.",
    );
  // Moving to the end would put this migration after pending ones that it was
  // written before. Applying those first can break it or strand a backfill.
  if (pending.length) {
    const waits = pending.find((s) => s.requires);
    return yield* fault(
      name,
      directory(pending[0]!) +
        " is not fully applied yet" +
        (waits
          ? ", and " +
            directory(waits) +
            " waits for backfill " +
            waits.requires
          : "") +
        ". A rebase moves a migration to the end, so all others must be applied." +
        finish +
        " See https://clickbox.dev/docs/recovery#rebase-while-other-migrations-are-pending for the order. Once it is fixed, clickbox migrate plan" +
        (waits ? " and clickbox backfill status " + waits.requires : "") +
        " will show what is left.",
    );
  }
  const jobs = yield* jobsRequiring(root, name);
  // This target passed that gate already. A new one could never reach it.
  // Look the job up by the name in requires.json, as apply does. A directory
  // listing can spell it differently on a file system that ignores case.
  let earlier;
  for (const step of rest)
    if (step.requires && (yield* jobRequires(root, step.requires)) === name) {
      earlier = step;
      break;
    }
  if (earlier)
    return yield* fault(
      name,
      directory(earlier) +
        " waited for backfill " +
        earlier.requires +
        ", which now requires this migration. A rebase would put it after " +
        directory(earlier) +
        ", so a new database could never run either. Nothing was changed. Set requires in backfills/" +
        earlier.requires +
        "/backfill.json back to a migration before " +
        directory(earlier) +
        ".",
    );
  // This is only a reminder, so it must not stop a rebase. null means unknown.
  const unfinished = yield* unfinishedJobs(root, id).pipe(
    Effect.orElseSucceed(() => null),
  );
  const notes = {
    ...(jobs.length && { jobs }),
    ...(unfinished?.length !== 0 && { unfinished }),
  };
  const replay = yield* openReplay(root);
  if (
    (yield* drift(rest, root, [], history, yield* expectedFrom(replay, rest)))
      .changes.length
  )
    return yield* fault(name, "Reconcile drift first.");
  const next = yield* replay.at([...rest, ...unpublished], unpublished);
  const desired = yield* replay.at(
    yield* withKept(
      yield* definitions(yield* desiredDirectory(root)),
      [...rest, ...unpublished],
      next,
    ),
  );
  if (differences(next, desired).length)
    return yield* fault(
      name,
      "Reordered history does not match schema/. Reconcile the branch changes first.",
    );
  const token = hash([
    id,
    name,
    all.map((s) => s.digest),
    jobs,
    yield* targetIdentity(id),
  ]).slice(0, 20);
  if (!confirm) return { confirmation: token, path: name, ...notes };
  if (confirm !== token)
    return yield* fault(name, "Stale approval. Preview again.");
  const date = new Date();
  const nextName =
    date.toISOString().replace(/\D/g, "").slice(0, 14) + name.slice(14);
  if (nextName.slice(0, 14) <= rest.at(-1)!.path.slice(0, 14))
    return yield* fault(
      name,
      "Wait until the latest published timestamp has passed.",
    );
  const target = resolve(root, nextName);
  if (yield* fs.exists(target)) return yield* fault(target, "Already exists.");
  yield* fs.rename(resolve(root, name), target);
  return { confirmation: null, path: target, ...notes };
}, Effect.scoped);
