import {
  checkMigrations,
  checkMigrationsAfterRun,
  checkOtherRuns,
  insertOutcome,
  isBound,
  running,
  sendBatch,
  startAttempt,
} from "./attempt.ts";
import { Database, refusedSetting } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import { editorTokens, migrationStatements } from "@clickbox/core/lexer";
import { resolve } from "node:path";
import { checkReplicas } from "./replicas.ts";
import {
  ActiveCluster,
  isShared,
  onCluster,
  readHistory,
  type Cluster,
} from "./cluster.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import {
  reconstruct,
  fault,
  hash,
  inspectSchema,
  drift,
  type Snapshot,
} from "./schema.ts";
import { replacedBy } from "./definition.ts";
import { replacingViews } from "./live-views.ts";
import {
  activeTables,
  describe,
  jobLabel,
  literalText,
  rebuildOf,
  rebuildsIn,
} from "./model.ts";
import { validateDeployment } from "./validate.ts";
import { knownSettings, refuseFilter, safeSettings } from "./settings.ts";
import {
  externalSteps,
  projectId,
  load,
  type MigrationSteps,
} from "./source.ts";
import {
  consistent,
  JournalName,
  backfillTable,
  jobJournal,
  MigrationJournal,
} from "./journal.ts";
import { isZone, plan, withoutRejections, type Event } from "./plan.ts";

import {
  decodeSpec,
  hasSettings,
  loadDefinition,
  planDefinition,
  type Planned,
} from "./backfill/planner.ts";
import { openWrites, reduceBatches } from "./backfill/progress.ts";
import {
  checkFinal,
  checkFindsAll,
  FinalIsOn,
  readFinal,
  unclear,
} from "./backfill/visible.ts";
import { executeBatches, type Options } from "./backfill/executor.ts";
import { checkViewAfterRun, compareDefinitions } from "./backfill/checked.ts";
import {
  makeServers,
  refuseServerDays,
  refuseServerQueries,
} from "./backfill/servers.ts";
import { checkedDefinitions, intervals } from "./backfill/ranges.ts";
import { checkFilter, unchecked } from "./backfill/scaffold.ts";
export { scaffoldJob } from "./backfill/scaffold.ts";
const identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_]\w*$/));
const config = Schema.Struct({
  source: identifier,
  destination: identifier,
  from: Schema.Int,
  to: Schema.Int,
  batchSize: Schema.Int,
  requires: Schema.optional(Schema.String),
  checked: Schema.optional(checkedDefinitions),
});
export type Backfill = Omit<typeof config.Type, "checked">;
const bound = (op: string, name: string) =>
  Schema.Struct({
    type: Schema.Literal("Function"),
    name: Schema.Literal(op),
    arguments: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({ type: Schema.Literal("Identifier"), name: identifier }),
        Schema.Struct({
          type: Schema.Literal("QueryParameter"),
          name: Schema.Literal(name),
          param_type: Schema.Literal("UInt64"),
        }),
      ]),
    }),
  });
const boundedInsert = Schema.is(
  Schema.Struct({
    type: Schema.Literal("InsertQuery"),
    database: Schema.optional(Schema.Never),
    table: Schema.Struct({ name: identifier }),
    settings: Schema.optional(Schema.Never),
    select: Schema.Struct({
      list_of_selects: Schema.Struct({
        children: Schema.Tuple([
          Schema.Struct({
            type: Schema.Literal("SelectQuery"),
            tables: Schema.Struct({
              children: Schema.Tuple([
                Schema.Struct({
                  table_expression: Schema.Struct({
                    database_and_table_name: Schema.Struct({
                      name: identifier,
                    }),
                  }),
                }),
              ]),
            }),
            where: Schema.Struct({
              name: Schema.Literal("and"),
              arguments: Schema.Struct({
                children: Schema.Tuple([
                  bound("greaterOrEquals", "from"),
                  bound("less", "to"),
                ]),
              }),
            }),
          }),
        ]),
      }),
    }),
  }),
);
// The column that splits the rows into batches, or nothing if the insert does
// not have the expected form.
export const boundedKey = (
  value: unknown,
  source: string,
  destination: string,
) => {
  if (!boundedInsert(value) || value.table.name !== destination) return;
  const query = value.select.list_of_selects.children[0];
  const [lower, upper] = query.where.arguments.children;
  const key = lower.arguments.children[0].name;
  if (
    query.tables.children[0].table_expression.database_and_table_name.name ===
      source &&
    key === upper.arguments.children[0].name
  )
    return key;
};
export const readJob = Effect.fn("Backfill.read")(function* (
  root: string,
  name: string,
) {
  if (!/^[a-z0-9_]+$/.test(name))
    return yield* fault(name, "Invalid backfill name.");
  const dir = resolve(root, "..", "backfills", name);
  const fs = yield* FileSystem.FileSystem;
  const read = (file: string) =>
    fs
      .readFileString(resolve(dir, file))
      .pipe(Effect.mapError(() => fault(name, "Missing " + file)));
  const raw = yield* read("backfill.json");
  const envelope = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        version: Schema.optional(Schema.Unknown),
        filter: Schema.optional(Schema.Unknown),
      }),
    ),
  )(raw).pipe(Effect.mapError(() => fault(name, "Invalid backfill.json")));
  // Without its definitions, a job keeps the revision it has without the field.
  if (envelope.version !== undefined) {
    const { checked, ...spec } = yield* decodeSpec(raw, name);
    const definition = yield* loadDefinition(
      name,
      spec,
      (yield* read("backfill.sql")).trim(),
      (yield* read("verify.sql")).trim(),
    );
    yield* checkFilter(name, spec, checked, definition.sql, definition.verify);
    return { ...definition, checked };
  }
  // This format ignores fields that it does not know, and would copy every row.
  if (envelope.filter !== undefined) return yield* unchecked(name);
  const { checked, ...spec } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(config),
  )(raw).pipe(Effect.mapError(() => fault(name, "Invalid backfill.json")));
  const { from, to, batchSize, source, destination } = spec;
  if (
    source === destination ||
    from < 0 ||
    to <= from ||
    batchSize < 1 ||
    Math.ceil((to - from) / batchSize) > 10000
  )
    return yield* fault(
      name,
      "Use distinct tables and a positive range of at most 10,000 batches.",
    );
  const sql = (yield* read("backfill.sql")).trim();
  const verify = (yield* read("verify.sql")).trim();
  for (const query of [sql, verify]) {
    const parts = yield* migrationStatements(query).pipe(
      Effect.mapError(() => fault(name, "Invalid SQL.")),
    );
    if (
      parts.length !== 1 ||
      !query.includes("{from:UInt64}") ||
      !query.includes("{to:UInt64}")
    )
      return yield* fault(
        name,
        "Use one statement with {from:UInt64} and {to:UInt64} bounds in each file.",
      );
  }
  const ast = yield* parseSql(sql).pipe(
    Effect.mapError(() => fault(name, "Invalid backfill SQL.")),
  );
  // Older versions accepted SETTINGS in the check, but refused the word anywhere
  // in the insert. Where only a name has it, the check can't have the clause.
  const named = /\bSETTINGS\b/i.test(sql);
  const check = named
    ? yield* parseSql(verify).pipe(
        Effect.mapError(() => fault(name, "Invalid verification SQL.")),
      )
    : undefined;
  yield* checkFilter(name, spec, checked, sql, verify);
  const key = boundedKey(ast, source, destination);
  if (
    key === undefined ||
    hasSettings(ast) ||
    hasSettings(check) ||
    !/^SELECT\s/i.test(verify)
  )
    return yield* fault(
      name,
      "Expected INSERT INTO destination SELECT ... FROM source WHERE key >= {from:UInt64} AND key < {to:UInt64} and a verification SELECT. FROM can't have a join or ARRAY JOIN.",
    );
  return {
    name,
    spec,
    sql,
    verify,
    checked,
    key,
    unclear: unclear(ast, key),
    revision: hash([spec, sql, verify]),
  };
});
type Job = Extract<
  Effect.Success<ReturnType<typeof readJob>>,
  { revision: string }
>;
const fingerprint = Effect.fn("Backfill.fingerprint")(function* (
  job: Job | Planned,
  projected?: Snapshot,
) {
  const { source, destination } = job.spec;
  const names = new Set([source, destination]);
  const objects = projected
    ? projected.filter((t) => names.has(t.name))
    : yield* inspectSchema(names);
  if (objects.length !== 2)
    return yield* fault(job.name, "Missing source or destination.");
  const db = yield* Database;
  const identities = yield* db.rows(
    "SELECT name, toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name IN ({src:String},{dst:String}) ORDER BY name",
    { src: source, dst: destination },
  );
  if (identities.length !== 2)
    return yield* fault(job.name, "Cannot verify table identities.");
  if ("batches" in job)
    return [job.revision, hash(identities), hash(objects)].join(":");
  // Positional INSERT depends on every destination column. Keep the
  // entire schema for dynamic projections and quoted identifiers too.
  const queries = job.sql + "\n" + job.verify;
  const dynamic = /[*"\x60]|\bCOLUMNS\s*\(/i.test(queries);
  const words = new Set(queries.match(/\w+/g));
  const { defaults, computed } = describe(
    yield* editorTokens(objects.find((t) => t.name === source)!.sql),
  );
  // An ALIAS is evaluated while the job reads it, from other columns. So is a
  // DEFAULT, for rows that were written before the column existed.
  const expressions = [...defaults].flatMap(([name, value]) =>
    literalText.test(value) ? [] : [name],
  );
  const whole =
    dynamic || [...computed, ...expressions].some((name) => words.has(name));
  const dependencies = objects.map((t) =>
    t.name !== source || whole
      ? t
      : {
          name: t.name,
          engine: t.engine,
          columns: t.columns
            .filter(([name]) => words.has(name))
            .map((pair) =>
              defaults.has(pair[0]) ? [...pair, defaults.get(pair[0])] : pair,
            ),
        },
  );
  return [job.revision, hash(identities), hash(dependencies)].join(":");
});

export function progress(
  events: readonly Event[],
  digest: string,
  total: number,
) {
  let completed = 0;
  // A rejected batch wrote nothing, so the job may run it again.
  const groups = Map.groupBy(withoutRejections(events), (e) => e.path);
  for (let i = 0; i < total; i++) {
    const group = groups.get(String(i));
    if (!group) break;
    if (
      group.length !== 2 ||
      group.some(
        (e) => e.digest !== digest || e.attempt !== group[0]!.attempt,
      ) ||
      !group.some((e) => e.phase === "started") ||
      !group.some((e) => e.phase === "succeeded")
    )
      return { completed, state: "blocked" } as const;
    completed++;
  }
  const verified = groups.get("verified");
  if (
    groups.size !== completed + Number(!!verified) ||
    (verified &&
      (completed !== total ||
        // Two runs can finish the job at the same time.
        new Set(verified.map((e) => e.attempt)).size !== verified.length ||
        verified.some((e) => e.digest !== digest || e.phase !== "verified")))
  )
    return { completed, state: "blocked" } as const;
  return {
    completed,
    state: verified ? "verified" : completed ? "paused" : "pending",
  } as const;
}
// Preserve evidence of acknowledged batches across schema-only changes.
function jobStatus(records: Event[], digest: string, total: number) {
  const batches = records.filter((e) => !e.path.startsWith("reverified/"));
  // Rejected batches wrote nothing, so they do not tie the job to a schema.
  const original = withoutRejections(batches)[0]?.digest ?? digest;
  const state = progress(batches, original, total);
  const [revision, identity] = digest.split(":");
  const [oldRevision, oldIdentity] = original.split(":");
  if (revision !== oldRevision)
    return {
      ...state,
      state: "blocked" as const,
      reason:
        "Detected changed job SQL, range or settings. Restore the original job files.",
    };
  if (identity !== oldIdentity)
    return {
      ...state,
      state: "blocked" as const,
      reason:
        "Source or destination table identity changed. Inspect the replacement before planning a new job.",
    };
  if (state.state === "blocked")
    return {
      ...state,
      reason:
        "Uncertain batch or inconsistent journal. Inspect the destination and batch attempts before retrying.",
    };
  if (original === digest) return state;
  if (state.state !== "verified")
    return {
      ...state,
      state: "blocked" as const,
      reason:
        "Schema changed before verification. Restore the original schema before resuming.",
    };
  const verified = records.some(
    (e) =>
      e.path === "reverified/" + digest &&
      e.digest === digest &&
      e.phase === "verified",
  );
  return {
    ...state,
    state: verified ? ("verified" as const) : ("needs verification" as const),
  };
}
// Only an isolated started row extending a valid prefix can be resolved.
// Simulate the acknowledgement before trusting the attempt or changing history.
function pendingBatch(
  records: Event[],
  digest: string,
  total: number,
  completed: number,
) {
  if (
    completed >= total ||
    records.some((e) => e.path.startsWith("reverified/"))
  )
    return;
  const started = withoutRejections(records).find(
    (e) => e.path === String(completed) && e.phase === "started",
  );
  if (
    !started ||
    started.digest !== digest ||
    records.filter((e) => e.attempt === started.attempt).length !== 1
  )
    return;
  const success = { ...started, phase: "succeeded" as const };
  const next = jobStatus([...records, success], digest, total);
  if (next.state === "paused" && next.completed === completed + 1)
    return { success, next };
}

// Rows that the job writes would disappear, and rows that it reads can change
// between two batches.
const refuseReplaced = (
  name: string,
  { source, destination }: { source: string; destination: string },
  views: Iterable<readonly [view: string, table: string]>,
) => {
  for (const [view, table] of views)
    if (table === source || table === destination)
      return Effect.fail(
        fault(
          name,
          `View ${view} replaces ${table} on every refresh, so a backfill cannot use it.`,
        ),
      );
  return Effect.void;
};

type JobTables = { readonly source: string; readonly destination: string };
const swaps = (s: MigrationSteps[number], job: JobTables) =>
  s.kind === "exchangeTables" &&
  [s.target, s.to].some((n) => n === job.source || n === job.destination);

// Whether the migration of a statement has already swapped a table of the job it
// waits for. The job was verified before that. It cannot be verified again, and
// the rest of the migration must still be able to run.
export const swappedBefore = (
  steps: MigrationSteps,
  step: MigrationSteps[number],
  job: JobTables,
) =>
  steps
    .slice(0, steps.indexOf(step))
    .some((s) => s.digest === step.digest && swaps(s, job));

/** Read a job and check everything about it that needs no schema or server. */
export const checkJob = Effect.fn("Backfill.check")(function* (
  root: string,
  name: string,
  steps: MigrationSteps,
) {
  const job = yield* readJob(root, name);
  const { source, destination, requires } = job.spec;
  // The job runs before the first migration that waits for it.
  const gated = steps.findIndex((s) => s.requires === name);
  const waiting = steps[gated]?.path.split("/")[0];
  const before = waiting
    ? steps.filter((s) => s.path.split("/")[0]! < waiting)
    : steps;
  if (requires && !before.some((s) => s.path.startsWith(requires + "/")))
    return yield* fault(name, "Missing or cyclic prerequisite " + requires);
  for (const table of [source, destination])
    if (!activeTables(before).has(table))
      return yield* fault(table, "Backfills require managed tables.");
  yield* refuseReplaced(name, job.spec, replacedBy(before));
  // Deploying checks this again at every statement that waits for the job.
  for (const [i, step] of steps.entries()) {
    if (step.requires !== name) continue;
    yield* refuseReplaced(step.path, job.spec, replacedBy(steps.slice(0, i)));
    if (swappedBefore(steps, step, job.spec)) continue;
    const lost = steps.slice(gated, i).find(
      (s) =>
        swaps(s, job.spec) ||
        // Creating a table that is already there changes nothing.
        (s.kind === "dropTable" &&
          (s.target === source || s.target === destination)) ||
        (s.kind === "renameTable" &&
          [s.target, s.to].some((t) => t === source || t === destination)),
    );
    if (lost)
      return yield* fault(
        step.path,
        `It waits for ${name}, but ${lost.path} removes or replaces a table of that job first. Move it to a later migration that does not wait.`,
      );
  }
  if ("ast" in job) {
    // Any supported partition key shows whether the range is valid.
    yield* Effect.try({
      try: () =>
        intervals(
          job.spec,
          job.spec.strategy === "partition" ? "toYYYYMM" : undefined,
        ),
      catch: (e) =>
        fault(name, e instanceof Error ? e.message : "Invalid range."),
    });
  }
  return job;
});

/**
 * Check a job against the schema that it runs on. A verified job is refused
 * when the revision that this returns changes.
 */
export const checkPlan = Effect.fn("Backfill.checkPlan")(function* (
  job: Effect.Success<ReturnType<typeof readJob>>,
  tables: Snapshot,
) {
  return "ast" in job
    ? (yield* planDefinition(job, tables)).revision
    : job.revision;
});

// The migration that a job requires. A draft that cannot be read must not block
// work that has nothing to do with it.
export const jobRequires = Effect.fn("Backfill.requires")(function* (
  root: string,
  job: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(resolve(root, "..", "backfills", job, "backfill.json"))
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ requires: Schema.String })),
        ),
      ),
      Effect.map((spec) => spec.requires),
      Effect.orElseSucceed(() => undefined),
    );
});
export const jobsRequiring = Effect.fn("Backfill.requiring")(function* (
  root: string,
  migration: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(root, "..", "backfills");
  if (!(yield* fs.exists(dir))) return [];
  const names = (yield* fs.readDirectory(dir)).sort();
  return yield* Effect.filter(names, (name) =>
    Effect.map(jobRequires(root, name), (requires) => requires === migration),
  );
});

// Jobs that have started and that the journal does not show as finished. That
// includes a job whose only batch was rejected. A verified row alone is not
// enough: another run of the same job can still insert, or have inserted twice.
// This reads the same rules as the status of a job, but not its files or tables,
// because a verified job stays finished when those change.
export function unfinished(events: readonly Event[]) {
  // The row of a time zone comes just before the start of its insert. Alone, it
  // shows no start, and that insert still looks for other work before it is sent.
  const names = events.flatMap((e) =>
    e.path.includes("/") && !isZone(e) ? e.path.split("/")[0]! : [],
  );
  return [...new Set(names)]
    .filter((name) => {
      const records = eventsFor(events, name);
      const base = records.filter((e) => !e.path.startsWith("reverified/"));
      const sent = withoutRejections(base);
      // Its table can be swapped without a copy, if the old one is empty by then.
      // A run that comes later is refused, and nothing would finish the job.
      if (rebuildOf(name) && !sent.length) return false;
      // `rebuild restart` has given up this copy. The record alone does not
      // show that nothing writes any more, but a bound insert can only write to
      // the table that was given up.
      if (rebuildOf(name) && sent.some((e) => e.path === "closed"))
        return !openWrites(sent).every(isBound);
      // A job can be verified for the first time after its schema changed.
      const again = records.find((e) => e.path.startsWith("reverified/"));
      const digest = sent[0]?.digest ?? "";
      const indexes = sent.flatMap(
        (e) => /^(?:v2\/(?:insert|check)\/)?(\d+)$/.exec(e.path)?.[1] ?? [],
      );
      const total = Math.max(-1, ...indexes.map(Number)) + 1;
      const { state } = sent.some((e) => e.path.startsWith("v2/"))
        ? reduceBatches(
            records,
            again?.digest ?? digest,
            Array.from({ length: total }, () => ({ from: "", to: "" })),
            // Only a job that follows the server's time zone records one.
            sent.some(isZone),
          )
        : progress(base, digest, total);
      return state !== "verified";
    })
    .sort();
}
// The files of a rebuild are its migration.
export const withFiles = Effect.fn("Backfill.withFiles")(function* (
  root: string,
  names: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.filter(names, (name) =>
    fs.exists(
      rebuildOf(name)
        ? resolve(root, rebuildOf(name)!)
        : resolve(root, "..", "backfills", name, "backfill.json"),
    ),
  );
});
// Started jobs whose files still exist. A job without files cannot resume.
export const unfinishedJobs = Effect.fn("Backfill.unfinished")(function* (
  root: string,
  id: string,
) {
  return yield* withFiles(root, unfinished(yield* jobJournal(id).read));
});

const count = (job: Job) =>
  Math.ceil((job.spec.to - job.spec.from) / job.spec.batchSize);
export const eventsFor = (events: readonly Event[], name: string) => {
  // Two commands can prove the same end of an attempt, and the second row can
  // arrive after everything else.
  const ends = new Set<string>();
  return events
    .filter((e) => {
      if (!e.path.startsWith(name + "/")) return false;
      if (e.phase !== "succeeded" && e.phase !== "failed") return true;
      const end = JSON.stringify([e.path, e.attempt, e.phase, e.digest]);
      return !ends.has(end) && !!ends.add(end);
    })
    .map((e) => ({ ...e, path: e.path.slice(name.length + 1) }));
};

const replacesTable = (path: string, job: string, waiting: string) =>
  fault(
    path,
    `EXCHANGE TABLES replaces a table of backfill ${job}, which has already started, and ${waiting} waits for that job. Give ${waiting} a new job that runs after the swap.`,
  );
// Jobs that have started and were never verified, by whether this checkout has
// their files. Only their names in the journal are left of the others.
const startedJobs = Effect.fn("Backfill.started")(function* (
  root: string,
  id: string | undefined,
  pending: MigrationSteps,
) {
  if (!id || !pending.some((s) => s.kind === "exchangeTables"))
    return { present: [], missing: [] };
  const names = unfinished(yield* jobJournal(id).read).sort();
  const present = yield* withFiles(root, names);
  return { present, missing: names.filter((n) => !present.includes(n)) };
});
// The approval of a swap covers these, because nothing else can.
export const jobsWithoutFiles = (
  root: string,
  id: string | undefined,
  pending: MigrationSteps,
) => Effect.map(startedJobs(root, id, pending), (jobs) => jobs.missing);

export const finishRebuild =
  "Check clickbox rebuild status <table>, then finish it with clickbox rebuild run <table>, or give up the copy with clickbox rebuild restart <table>.";
// Its rows would reach the table while the rebuild copies it, and neither the
// swap nor the backfill could finish first. A job that has sent something must be
// able to continue. One with only refused attempts can wait, because the copy
// can finish without it.
const refuseDuringRebuild = (name: string, history: readonly Event[]) => {
  const rebuild = unfinished(history).find(rebuildOf);
  return rebuild && !withoutRejections(eventsFor(history, name)).length
    ? Effect.fail(
        fault(
          name,
          `${jobLabel(rebuild)} has started and is not verified, so no backfill can start. ${finishRebuild}`,
        ),
      )
    : Effect.void;
};

// A swap must not put a table in place that a job has filled only in part. Views
// can carry its rows to any table, and a table can have another name since. So
// no swap runs while any job is unfinished, whatever tables it uses.
export const checkUnfinished = Effect.fn("Backfill.checkUnfinished")(function* (
  root: string,
  id: string | undefined,
  pending: MigrationSteps,
  approved?: readonly string[],
) {
  const { present, missing } = yield* startedJobs(root, id, pending);
  for (const name of present) {
    // From the first statement that waits for it, the job is verified.
    // Right before the swap is sent, that no longer holds by itself: another run
    // of the job can have started since.
    const waiting = approved
      ? -1
      : pending.findIndex((s) => s.requires === name);
    const before = waiting < 0 ? pending : pending.slice(0, waiting);
    if (waiting >= 0) {
      const { spec } = yield* readJob(root, name);
      const swap = before.find((s) => swaps(s, spec));
      if (swap)
        return yield* replacesTable(swap.path, name, pending[waiting]!.path);
    }
    const swap = before.find((s) => s.kind === "exchangeTables");
    if (swap && rebuildOf(name))
      return yield* fault(
        swap.path,
        `${jobLabel(name)} has started and is not verified. No swap can run until it is. ${finishRebuild}`,
      );
    if (swap)
      return yield* fault(
        swap.path,
        `Backfill ${name} has started and is not verified, or its history shows inserts that overlap or have no outcome. No swap can run, because a table can hold only a part of its rows, or rows twice, also through a view. Check clickbox backfill status ${name}, then finish and verify it. If you no longer need it and neither swapped table holds such rows, delete backfills/${name}.`,
      );
  }
  const unapproved = missing.find((name) => !approved?.includes(name));
  if (approved && unapproved)
    return yield* fault(
      pending.find((s) => s.kind === "exchangeTables")!.path,
      `${jobLabel(unapproved)} has started and is not verified, or has overlapping inserts, and the approval does not cover it, because its files are not in this checkout. Review migrate plan again.`,
    );
});

/**
 * The tables that a job has filled, also through views that are gone by now. They
 * have the names that they have right before this step.
 */
export const filledBy = Effect.fn("Backfill.filledBy")(function* (
  root: string,
  steps: MigrationSteps,
  step: MigrationSteps[number],
  cluster: Cluster,
) {
  const { spec } = yield* readJob(root, step.requires!);
  const before = steps.slice(0, steps.indexOf(step));
  const names = new Set(
    cluster.throughViews(spec.destination, step.path, true).filled,
  );
  for (const s of before)
    if (s.kind === "renameTable" && names.has(s.target)) names.add(s.to);
  const active = activeTables(before);
  return [...names].filter((name) => active.has(name));
});

export const gate = Effect.fn("Backfill.gate")(function* (
  root: string,
  id: string | undefined,
  steps: MigrationSteps,
  pending: MigrationSteps,
) {
  yield* checkUnfinished(root, id, pending);
  const gated = pending.filter((s) => s.requires);
  if (!gated.length) return;
  if (!id)
    return yield* fault(root, "Backfill prerequisites require a project ID.");
  const events = yield* jobJournal(id).read;
  let blocker;
  for (const step of gated) {
    const job = yield* readJob(root, step.requires!);
    if (
      job.spec.requires &&
      (!steps.some((s) => s.path.startsWith(job.spec.requires + "/")) ||
        job.spec.requires >= step.path.split("/")[0]!)
    )
      return yield* fault(
        step.path,
        "Missing or cyclic prerequisite " + job.spec.requires,
      );
    yield* refuseReplaced(
      step.path,
      job.spec,
      replacedBy(steps.slice(0, steps.indexOf(step))),
    );
    if (swappedBefore(steps, step, job.spec)) continue;
    const records = eventsFor(events, job.name);
    // Like in unfinished, a time zone alone shows no start.
    const started = records.some((e) => !isZone(e));
    const before = pending.slice(0, pending.indexOf(step));
    // Fail before the swap, because the job can never continue after it. An
    // earlier blocker does not stop the swap, so check this for every job.
    const swap = before.find((s) => swaps(s, job.spec));
    if (swap && started)
      return yield* replacesTable(swap.path, job.name, step.path);
    if (blocker) continue;
    if (!started) {
      blocker = { path: step.path, job: job.name };
      continue;
    }
    const projected = before.some(
      (s) =>
        s.kind !== "insert" &&
        [job.spec.source, job.spec.destination].some(
          (n) => n === s.target || (s.kind === "renameTable" && s.to === n),
        ),
    )
      ? yield* reconstruct(steps.slice(0, steps.indexOf(step)), undefined, root)
      : undefined;
    const prepared =
      "ast" in job
        ? yield* planDefinition(
            job,
            projected ??
              (yield* inspectSchema(
                new Set([job.spec.source, job.spec.destination]),
              )),
          )
        : job;
    const digest = yield* fingerprint(prepared, projected);
    const status =
      "batches" in prepared
        ? reduceBatches(
            records,
            digest,
            prepared.batches,
            prepared.followsServer,
          )
        : jobStatus(records, digest, count(prepared));
    if (status.state !== "verified")
      blocker = {
        path: step.path,
        job: job.name,
        reason:
          status.state === "needs verification"
            ? (projected
                ? "Reverify after applying the prefix with "
                : "Reverify with ") +
              "clickbox backfill reverify " +
              job.name +
              " --ingestion-paused."
            : "reason" in status
              ? status.reason
              : "Check clickbox backfill status " + job.name,
      };
  }
  return blocker;
});

// A connection that uses the safe settings. A server can forbid changing one.
export const safely = Effect.fn("Backfill.safely")(function* (name: string) {
  const db = yield* Database;
  const settings = yield* knownSettings(db);
  // Embedded chDB has no user settings.
  if (!db.withSettings) return db;
  const safe = db.withSettings(settings);
  const answer = yield* Effect.result(safe.rows("SELECT 1"));
  if (answer._tag === "Success") {
    yield* refuseFilter(safe, name);
    return safe;
  }
  // Only a refusal says something about the settings.
  if (!refusedSetting(answer.failure))
    return yield* Effect.fail(answer.failure);
  // The values of the user. They can cut this answer short. A setting that it does
  // not show counts as wrong.
  const own = db.withSettings(
    Object.fromEntries(Object.keys(settings).map((s) => [s, undefined])),
  );
  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
  )(
    yield* own.rows(
      "SELECT name, value FROM system.settings WHERE name IN (" +
        Object.keys(settings)
          .map((s) => `'${s}'`)
          .join(", ") +
        ")",
    ),
  );
  const values = new Map(rows.map((s) => [s.name, s.value]));
  const wrong = Object.entries(settings).filter(
    ([setting, value]) =>
      values.get(setting) !== value &&
      // An older server does not have it.
      (setting in safeSettings || values.has(setting)),
  );
  if (wrong.length)
    return yield* fault(
      name,
      "The settings of your ClickHouse user can make a copy, a swap or its check wrong without an error, and the server does not let Clickbox change them. Set " +
        wrong
          .map(([setting, value]) => {
            const now = values.get(setting);
            return `${setting} = '${value}' (now ${now === undefined ? "unknown" : `'${now}'`})`;
          })
          .join(", ") +
        ". Then run the same command again. A job that has started continues where it stopped.",
    );
  // Nothing shows a limit. Never go on with the settings of the user.
  return yield* Effect.fail(answer.failure);
});

const runOn = Effect.fn("Backfill.actionOn")(function* (
  root: string,
  name: string,
  action: string,
  paused: boolean,
  limit: number | undefined,
  options: Options,
  {
    steps,
    shared,
  }: { readonly steps: MigrationSteps; readonly shared: boolean },
) {
  const job = yield* readJob(root, name);
  const id = yield* projectId(root);
  if (!id) return yield* fault(name, "A project ID is required.");
  // These read rows that every server must have.
  const waits = ["run", "resume", "reverify"].includes(action);
  if (shared && waits) {
    if (!("ast" in job))
      return yield* fault(
        name,
        'This job has no "version" in backfill.json, and Clickbox runs such jobs only in projects without replicated tables. Create it again with clickbox backfill create. See https://clickbox.dev/docs/backfills#replicated-tables',
      );
    yield* refuseServerQueries(job);
  }
  // resolve only settles an earlier run. So does pause, unless there is none.
  if (!shared && waits) yield* checkReplicas({ project: true, jobs: true });
  const db = yield* Database;
  const journal = jobJournal(id);
  const migrations = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const migrationEvents = yield* migrations.read;
  const pending = yield* Effect.fromResult(plan(steps, migrationEvents));
  const applied = steps.slice(0, steps.length - pending.length);
  const { source, destination, requires } = job.spec;
  if (
    requires &&
    (!applied.some((s) => s.path.startsWith(requires + "/")) ||
      pending.some((s) => s.path.startsWith(requires + "/")))
  )
    return yield* fault(name, "Apply prerequisite " + requires + " first.");
  for (const table of [source, destination])
    if (!activeTables(applied).has(table))
      return yield* fault(table, "Backfills require managed tables.");
  if (["plan", "run", "resume", "reverify"].includes(action)) {
    // Only the copy may write here, and rebuild restart drops the table.
    const rebuild = rebuildsIn(steps).find(
      (r) =>
        pending.includes(r.rename) && [source, destination].includes(r.fresh),
    );
    if (rebuild)
      return yield* fault(
        name,
        `${rebuild.fresh} belongs to rebuild ${rebuild.migration} until its migration is applied, so no backfill can use it.`,
      );
    yield* refuseReplaced(name, job.spec, replacedBy(applied));
    const views = yield* replacingViews([source, destination]);
    yield* refuseReplaced(
      name,
      job.spec,
      [...views].map(([table, view]) => [view, table] as const),
    );
  }

  const history = yield* journal.read;
  const records = eventsFor(history, name);
  if (action === "run" || action === "resume")
    yield* refuseDuringRebuild(name, history);
  if (!shared && action === "pause" && !records.length)
    yield* checkReplicas({ project: true, jobs: true });
  const pauseKey = name + ".pause";
  const pauses = history.filter((e) => e.path === pauseKey).length;
  const resumes = history.filter((e) => e.path === name + ".resume").length;
  if ("ast" in job) {
    const objects = yield* inspectSchema(new Set([source, destination]));
    const prepared = yield* planDefinition(job, objects);
    if (shared && waits) yield* refuseServerDays(prepared);
    const digest = yield* fingerprint(prepared, objects);
    const cluster = yield* ActiveCluster;
    return yield* executeBatches(prepared, {
      id,
      digest,
      servers:
        cluster && waits
          ? yield* makeServers(
              job,
              digest,
              journal,
              cluster,
              pending[0]?.path,
              action === "reverify",
            )
          : undefined,
      records,
      pauses,
      resumes,
      action,
      paused,
      limit,
      options,
      applied,
      migrationEvents,
      root,
      checked: job.checked,
    });
  }
  if (options.concurrency !== undefined || options.batch !== undefined)
    return yield* fault(
      name,
      "Use a version 2 job for --concurrency or --batch.",
    );
  const { from, to, batchSize } = job.spec;
  const digest = yield* fingerprint(job);
  const total = count(job);
  const status = jobStatus(records, digest, total);
  const requested = status.state !== "verified" && pauses > resumes;
  if (action === "run" && requested)
    return yield* fault(
      name,
      "Pause requested. Use backfill resume to continue.",
    );
  if (action === "reverify" && status.state !== "needs verification")
    return yield* fault(
      name,
      "Reverification requires a completed job with unchanged SQL, range and table identities and a changed schema.",
    );
  if (
    status.state === "needs verification" &&
    !["status", "plan", "reverify"].includes(action)
  )
    return yield* fault(
      name,
      "Review the changed schema and run clickbox backfill reverify " +
        name +
        " --ingestion-paused.",
    );
  const candidate =
    status.state === "blocked" &&
    ["status", "pause", "resolve"].includes(action)
      ? pendingBatch(records, digest, total, status.completed)
      : undefined;
  if (action === "resolve") {
    if (!candidate)
      return yield* fault(
        name,
        "Expected one unresolved batch with unchanged job, tables and schema.",
      );
    const { success, next } = candidate;
    yield* insertOutcome(success.attempt, destination);
    yield* journal.append({ ...success, path: name + "/" + success.path });
    return { name, total, ...next, attempt: success.attempt };
  }
  const summary =
    candidate && (yield* running(candidate.success.attempt))
      ? { name, total, completed: status.completed, state: "running" as const }
      : { name, total, ...status };
  if (action === "status")
    return requested ? { ...summary, pauseRequested: true } : summary;
  if (action === "pause") {
    if (requested) return { ...summary, state: "pause requested" };
    if (status.state === "verified") return summary;
    yield* journal.prepare;
    yield* journal.append({
      path: pauseKey,
      attempt: crypto.randomUUID(),
      phase: "pause",
      digest,
    });
    return { ...summary, state: "pause requested" };
  }
  if (action === "plan") {
    const { checked, key, unclear: _, ...plan } = job;
    return {
      ...summary,
      ...plan,
      comparesDefinitions: !!checked,
      readsAll: `${source}.${key}`,
    };
  }
  if (status.state === "blocked") return yield* fault(name, status.reason);
  if (status.state === "verified") return summary;
  if (!paused)
    return yield* fault(
      name,
      "Pause ingestion and confirm with --ingestion-paused.",
    );
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    return yield* fault(name, "Expected positive --batches.");
  const { changes, expected } = yield* drift(
    applied,
    root,
    [],
    migrationEvents,
  );
  if (changes.length)
    return yield* fault(name, "Schema drift. Run schema diff.");
  const view =
    job.checked && action !== "reverify"
      ? yield* compareDefinitions(
          name,
          job.spec,
          job.checked,
          expected,
          applied,
          status.completed > 0 ? "resume" : "start",
        )
      : undefined;
  if (
    !withoutRejections(records).length &&
    // Another replica may hold rows this one has not fetched yet.
    (yield* db.rows("SELECT 1 FROM " + destination + " LIMIT 1" + consistent))
      .length
  )
    return yield* fault(
      name,
      "Use an empty isolated destination to avoid double counting.",
    );
  yield* journal.prepare;
  // Overlapping pause commands can both append. Acknowledge only the
  // requests in this snapshot so a later pause still stops the worker.
  if (action === "resume") {
    for (let i = resumes; i < pauses; i++) {
      yield* journal.append({
        path: name + ".resume",
        attempt: crypto.randomUUID(),
        phase: "pause",
        digest,
      });
    }
  }
  const rows = {
    source,
    destination,
    column: job.key,
    unclear: job.unclear,
    where: (column: string) =>
      `${column} >= {from:UInt64} AND ${column} < {to:UInt64}`,
    bounds: { from: String(from), to: String(to) },
  };
  yield* checkFinal(
    name,
    rows,
    action === "reverify"
      ? action
      : status.completed === 0
        ? "start"
        : "resume",
  );
  // A job whose filter is unclear must not copy more batches either.
  const next = action === "reverify" ? action : "resume";
  if (status.completed === 0 || job.unclear)
    yield* checkFindsAll(name, rows, status.completed === 0 ? "start" : next);
  const save = (part: string, attempt: string, phase: Event["phase"]) =>
    journal.append({ path: name + "/" + part, attempt, digest, phase });
  let completed = status.completed;
  while (completed < total && completed - status.completed < (limit ?? total)) {
    const [signal] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ n: Schema.Number })]),
    )(
      yield* db.rows(
        "SELECT toUInt32(count()) AS n FROM " +
          backfillTable(yield* JournalName) +
          " WHERE project={id:UUID} AND database_name=currentDatabase() AND path={key:String}" +
          consistent,
        { id, key: pauseKey },
      ),
    );
    if (signal.n > pauses) return { ...summary, completed, state: "paused" };
    const start = from + completed * batchSize;
    const attempt = crypto.randomUUID();
    const params = {
      from: String(start),
      to: String(Math.min(to, start + batchSize)),
    };
    const event = { path: name + "/" + completed, attempt, digest };
    yield* startAttempt(journal, event);
    yield* checkOtherRuns(id, name, journal, event);
    if (completed === status.completed)
      yield* checkMigrations(id, migrationEvents, journal, event);
    const grant = yield* sendBatch(
      { sql: job.sql, attempt, target: destination, params },
      (phase) => save(String(completed), attempt, phase),
      (stopped) =>
        fault(
          name,
          "Unknown outcome for batch " +
            completed +
            " (" +
            attempt +
            "). Automatic retry blocked." +
            stopped,
        ),
    );
    if (grant)
      return yield* fault(
        name,
        "ClickHouse rejected batch " +
          completed +
          " (ACCESS_DENIED). Grant " +
          grant +
          " and run the backfill again.",
      );
    completed++;
  }
  if (completed < total) return { ...summary, completed, state: "paused" };
  yield* checkFindsAll(name, rows, next);
  const check = yield* db.rows(job.verify, rows.bounds);
  if (
    check.length !== 1 ||
    !Schema.is(Schema.Struct({ ok: Schema.Literals([1, true]) }))(check[0])
  )
    return yield* fault(
      name,
      "Verification failed. ClickHouse may have skipped rows in single batches, although it finds them in the whole range. See https://clickbox.dev/docs/backfills#if-clickhouse-skips-rows. Otherwise fix the data and resume to verify without reinserting.",
    );
  if (view !== undefined)
    yield* checkViewAfterRun(name, view, destination, expected, applied);
  yield* checkMigrationsAfterRun(id, name, migrationEvents);
  yield* save(
    action === "reverify" ? "reverified/" + digest : "verified",
    crypto.randomUUID(),
    "verified",
  );
  return { ...summary, completed, state: "verified" };
});

const runAction = Effect.fn("Backfill.action")(function* (
  root: string,
  name: string,
  action: string,
  paused: boolean,
  limit?: number,
  options: Options = {},
) {
  // The others write to the history too.
  const steps = yield* load(root);
  const external = yield* externalSteps(root);
  const shared = yield* isShared({ steps, external });
  const reads = action === "status" || action === "plan";
  // Which tables a batch also fills through views.
  const views = shared && !reads ? yield* validateDeployment(steps) : undefined;
  const project = { steps, external, ...(views ? { views } : {}) };
  const db = yield* Database;
  const act = runOn(root, name, action, paused, limit, options, {
    steps,
    shared,
  });
  // Without replicated tables, both only run the action.
  return yield* (
    reads
      ? readHistory(project, act)
      : onCluster(project, yield* projectId(root), act, true)
  ).pipe(
    Effect.provideService(
      Database,
      // A batch or a check must read from one server, which has all rows.
      shared && !reads
        ? db.withSettings!({ enable_parallel_replicas: "0" })
        : db,
    ),
  );
});

export const runJob = Effect.fn("Backfill.run")(function* (
  ...args: Parameters<typeof runAction>
) {
  const [, name, action] = args;
  if (!["run", "resume", "reverify"].includes(action))
    return yield* runAction(...args);
  const db = yield* Database;
  const safe = yield* safely(name);
  // The user's own value, read with all other safe settings, or the query cache
  // or a limit could spoil the answer.
  const others = { ...(yield* knownSettings(db)), final: undefined };
  const final =
    safe !== db &&
    (yield* readFinal.pipe(
      Effect.provideService(Database, db.withSettings?.(others) ?? db),
    ));
  return yield* runAction(...args).pipe(
    Effect.provideService(Database, safe),
    Effect.provideService(FinalIsOn, final),
  );
});
