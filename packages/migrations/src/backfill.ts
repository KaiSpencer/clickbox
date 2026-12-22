import { insertOutcome, running, startAttempt } from "./attempt.ts";
import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import { editorTokens, migrationStatements } from "@clickbox/core/lexer";
import { resolve } from "node:path";
import { checkReplicas } from "./replicas.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { validateDeployment } from "./validate.ts";
import {
  reconstruct,
  fault,
  hash,
  inspectSchema,
  drift,
  type Snapshot,
} from "./schema.ts";
import { definedViews, replacedBy, viewParts } from "./definition.ts";
import { replacingViews } from "./live-views.ts";
import { activeTables, describe, literalText } from "./model.ts";
import { projectId, load, type MigrationSteps } from "./source.ts";
import {
  consistent,
  JournalName,
  backfillTable,
  jobJournal,
  MigrationJournal,
} from "./journal.ts";
import { plan, rejectedGrant, withoutRejections, type Event } from "./plan.ts";

import {
  decodeSpec,
  loadDefinition,
  planDefinition,
  type Planned,
} from "./backfill/planner.ts";
import { reduceBatches, unfinished } from "./backfill/progress.ts";
import { executeBatches, type Options } from "./backfill/executor.ts";
import { intervals, predicate, type Spec } from "./backfill/ranges.ts";
export {
  loadDefinition,
  planDefinition,
  verified,
} from "./backfill/planner.ts";
export { params } from "./backfill/ranges.ts";
const identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_]\w*$/));
const config = Schema.Struct({
  source: identifier,
  destination: identifier,
  from: Schema.Int,
  to: Schema.Int,
  batchSize: Schema.Int,
  requires: Schema.optional(Schema.String),
});
export type Backfill = typeof config.Type;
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
export const validateBounds = (
  value: unknown,
  source: string,
  destination: string,
) => {
  if (!boundedInsert(value) || value.table.name !== destination) return false;
  const query = value.select.list_of_selects.children[0];
  const [lower, upper] = query.where.arguments.children;
  return (
    query.tables.children[0].table_expression.database_and_table_name.name ===
      source &&
    lower.arguments.children[0].name === upper.arguments.children[0].name
  );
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
      Schema.Struct({ version: Schema.optional(Schema.Unknown) }),
    ),
  )(raw).pipe(Effect.mapError(() => fault(name, "Invalid backfill.json")));
  if (envelope.version !== undefined)
    return yield* loadDefinition(
      name,
      yield* decodeSpec(raw, name),
      (yield* read("backfill.sql")).trim(),
      (yield* read("verify.sql")).trim(),
    );
  const spec = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(config))(
    raw,
  ).pipe(Effect.mapError(() => fault(name, "Invalid backfill.json")));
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
  if (
    !validateBounds(ast, source, destination) ||
    /\bSETTINGS\b/i.test(sql) ||
    !/^SELECT\s/i.test(verify)
  )
    return yield* fault(
      name,
      "Expected INSERT INTO destination SELECT ... FROM source WHERE key >= {from:UInt64} AND key < {to:UInt64} and a verification SELECT.",
    );
  return { name, spec, sql, verify, revision: hash([spec, sql, verify]) };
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
        verified.length !== 1 ||
        verified[0]?.digest !== digest ||
        verified[0].phase !== "verified"))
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
  const original = batches[0]?.digest ?? digest;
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
    const lost = steps.slice(gated, i).find(
      (s) =>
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

// Started jobs whose files still exist. A job without files cannot resume.
export const unfinishedJobs = Effect.fn("Backfill.unfinished")(function* (
  root: string,
  id: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.filter(unfinished(yield* jobJournal(id).read), (name) =>
    fs.exists(resolve(root, "..", "backfills", name, "backfill.json")),
  );
});

const count = (job: Job) =>
  Math.ceil((job.spec.to - job.spec.from) / job.spec.batchSize);
const eventsFor = (events: readonly Event[], name: string) =>
  events
    .filter((e) => e.path.startsWith(name + "/"))
    .map((e) => ({ ...e, path: e.path.slice(name.length + 1) }));

// A swap must not put a table in place that a job has filled only in part. The
// gate handles a job that a pending migration waits for.
const checkHalfFilled = Effect.fn("Backfill.halfFilled")(function* (
  root: string,
  id: string | undefined,
  pending: MigrationSteps,
) {
  const swaps = pending.flatMap((s) =>
    s.kind === "exchangeTables" ? [s] : [],
  );
  if (!id || !swaps.length) return;
  const awaited = new Set(pending.map((s) => s.requires));
  for (const name of yield* unfinishedJobs(root, id)) {
    if (awaited.has(name)) continue;
    const { spec } = yield* readJob(root, name);
    for (const swap of swaps)
      for (const table of [swap.target, swap.to])
        if (table === spec.source || table === spec.destination)
          return yield* fault(
            swap.path,
            `Backfill ${name} has started and is not verified, and it uses ${table}. Finish and verify it before the swap, or delete backfills/${name} if you no longer need it.`,
          );
  }
});

export const gate = Effect.fn("Backfill.gate")(function* (
  root: string,
  id: string | undefined,
  steps: MigrationSteps,
  pending: MigrationSteps,
) {
  yield* checkHalfFilled(root, id, pending);
  const gated = pending.filter((s) => s.requires);
  if (!gated.length) return;
  if (!id)
    return yield* fault(root, "Backfill prerequisites require a project UUID.");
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
    if (blocker) continue;
    const swaps = (s: MigrationSteps[number]) =>
      s.kind === "exchangeTables" &&
      [s.target, s.to].some(
        (n) => n === job.spec.source || n === job.spec.destination,
      );
    // The job was verified before this migration swapped its table. It cannot be
    // verified again, and the rest of the migration must still be able to run.
    if (
      steps
        .slice(0, steps.indexOf(step))
        .some((s) => s.digest === step.digest && swaps(s))
    )
      continue;
    const records = eventsFor(events, job.name);
    if (!records.length) {
      blocker = { path: step.path, job: job.name };
      continue;
    }
    const before = pending.slice(0, pending.indexOf(step));
    // Fail before the swap, because the job can never continue after it.
    const swap = before.find(swaps);
    if (swap)
      return yield* fault(
        swap.path,
        `EXCHANGE TABLES replaces a table of backfill ${job.name}, which has already started, and ${step.path} waits for that job. Give ${step.path} a new job that runs after the swap.`,
      );
    const projected = before.some(
      (s) =>
        s.kind !== "insert" &&
        [job.spec.source, job.spec.destination].some(
          (n) =>
            n === s.target ||
            ((s.kind === "renameTable" || s.kind === "exchangeTables") &&
              s.to === n),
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
        ? reduceBatches(records, digest, prepared.batches)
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

export const runJob = Effect.fn("Backfill.run")(function* (
  root: string,
  name: string,
  action: string,
  paused: boolean,
  limit?: number,
  options: Options = {},
) {
  const job = yield* readJob(root, name);
  const id = yield* projectId(root);
  if (!id) return yield* fault(name, "A project UUID is required.");
  // resolve only settles an earlier run. So does pause, unless there is none.
  if (["run", "resume", "reverify"].includes(action))
    yield* checkReplicas({ project: true, jobs: true });
  const db = yield* Database;
  const journal = jobJournal(id);
  const steps = yield* load(root);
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
  if (action === "pause" && !records.length)
    yield* checkReplicas({ project: true, jobs: true });
  const pauseKey = name + ".pause";
  const pauses = history.filter((e) => e.path === pauseKey).length;
  const resumes = history.filter((e) => e.path === name + ".resume").length;
  if ("ast" in job) {
    const objects = yield* inspectSchema(new Set([source, destination]));
    const prepared = yield* planDefinition(job, objects);
    return yield* executeBatches(prepared, {
      id,
      digest: yield* fingerprint(prepared, objects),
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
  if (action === "plan") return { ...summary, ...job };
  if (status.state === "blocked") return yield* fault(name, status.reason);
  if (status.state === "verified") return summary;
  if (!paused)
    return yield* fault(
      name,
      "Pause ingestion and confirm with --ingestion-paused.",
    );
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    return yield* fault(name, "Expected positive --batches.");
  if ((yield* drift(applied, root, [], migrationEvents)).changes.length)
    return yield* fault(name, "Schema drift. Run schema diff.");
  if (
    !records.length &&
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
    yield* startAttempt(journal, {
      path: name + "/" + completed,
      attempt,
      digest,
    });
    const grant = yield* db.command(job.sql, attempt, params).pipe(
      Effect.as(undefined),
      // Only a recognised rejection proves that the batch wrote nothing.
      Effect.catch((error) => {
        const grant = rejectedGrant(error, destination, true);
        return grant === undefined ? Effect.fail(error) : Effect.succeed(grant);
      }),
      Effect.tap((grant) =>
        save(String(completed), attempt, grant ? "failed" : "succeeded"),
      ),
      Effect.mapError(() =>
        fault(
          name,
          "Unknown outcome for batch " +
            completed +
            " (" +
            attempt +
            "). Automatic retry blocked.",
        ),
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
  const check = yield* db.rows(job.verify, {
    from: String(from),
    to: String(to),
  });
  if (
    check.length !== 1 ||
    !Schema.is(Schema.Struct({ ok: Schema.Literals([1, true]) }))(check[0])
  )
    return yield* fault(
      name,
      "Verification failed. Fix the data and resume to verify without reinserting.",
    );
  yield* save(
    action === "reverify" ? "reverified/" + digest : "verified",
    crypto.randomUUID(),
    "verified",
  );
  return { ...summary, completed, state: "verified" };
});

// Only scaffold transformations whose grouping key is also the batch key.
// Each group must be wholly contained in one half-open interval.
export const scaffoldJob = Effect.fn("Backfill.create")(function* (
  root: string,
  name: string,
  view: string,
  lower: string | number,
  upper: string | number,
  batchSize: number,
  strategy?: string,
  concurrency?: number,
  unit?: string,
) {
  const from = Number(lower),
    to = Number(upper);
  if (!/^[a-z0-9_]+$/.test(name) || !view)
    return yield* fault(name, "Provide a name and managed --view.");
  const history = yield* load(root);
  const definition = (yield* definedViews(history)).findLast(
    (s) => s.target === view,
  );
  if (definition?.kind !== "view")
    return yield* fault(view, "Expected a managed incremental view.");
  if (definition.refresh)
    return yield* fault(
      view,
      "A view with REFRESH reads its tables on a schedule, so it has no missing rows to fill. Expected a managed incremental view.",
    );
  const views = yield* validateDeployment(history);
  const info = views.get(definition.path)!;
  const { source, destination } = info;
  const snapshot = yield* reconstruct(history, undefined, root);
  // The whole query, because WITH can give the key another meaning.
  const whole = (yield* viewParts(definition.sql))?.select ?? "";
  const projection = (yield* editorTokens(whole)).map((t) => t.text).join(" ");
  const match =
    /^SELECT (\w+) , count \( \) AS (\w+) FROM (\w+) GROUP BY (\w+)$/i.exec(
      projection,
    );
  const key = match?.[1],
    alias = match?.[2];
  const target = snapshot.find((t) => t.name === destination);
  const columnType = snapshot
    .find((t) => t.name === source)
    ?.columns.find(([c]) => c === key)?.[1];
  if (
    !key ||
    !alias ||
    match?.[3] !== source ||
    match[4] !== key ||
    target?.columns.length !== 2 ||
    target.columns[0]?.[0] !== key ||
    target.columns[1]?.[0] !== alias ||
    !columnType
  )
    return yield* fault(
      view,
      "Automatic backfill requires an unsigned grouping key and count() with matching destination columns, or a temporal grouping key.",
    );
  const numeric = /^UInt(8|16|32|64)$/.test(columnType);
  const requires = definition.path.split("/")[0]!;
  let spec: Backfill | Spec;
  let filter = key + " >= {from:UInt64} AND " + key + " < {to:UInt64}";
  if (numeric && !strategy && concurrency === undefined && !unit) {
    if (
      ![from, to, batchSize].every(Number.isSafeInteger) ||
      from < 0 ||
      to <= from ||
      batchSize <= 0 ||
      Math.ceil((to - from) / batchSize) > 10000
    )
      return yield* fault(
        name,
        "Provide a name and a bounded --from, --to, --batch-size range.",
      );
    spec = { source, destination, from, to, batchSize, requires };
  } else {
    if (
      !numeric &&
      !["Date", "DateTime", "DateTime('UTC')"].includes(columnType)
    )
      return yield* fault(
        view,
        "Automatic backfill requires an unsigned grouping key or a Date or DateTime key.",
      );
    if (
      target.columns[0][1] !== columnType ||
      target.columns[1][1] !== "UInt64"
    )
      return yield* fault(
        view,
        "Match the source key type and use a UInt64 count in the destination.",
      );
    if (strategy === "partition" && (!Number.isNaN(batchSize) || unit))
      return yield* fault(
        name,
        "Omit --batch-size and --unit for partition batching.",
      );
    if (numeric && unit)
      return yield* fault(name, "Use --unit only for temporal ranges.");
    spec = yield* decodeSpec(
      JSON.stringify({
        version: 2,
        source,
        destination,
        requires,
        strategy: strategy ?? "range",
        concurrency,
        range: numeric
          ? { column: key, type: "UInt64", from, to }
          : {
              column: key,
              type: columnType === "Date" ? "Date" : "DateTime",
              from: lower,
              to: upper,
            },
        batchSize:
          strategy === "partition"
            ? undefined
            : numeric
              ? batchSize
              : { unit: unit ?? "day", count: batchSize },
      }),
      name,
    );
    filter = predicate(spec.range);
  }
  const query =
    "SELECT " +
    key +
    ", count() AS " +
    alias +
    " FROM " +
    source +
    " WHERE " +
    filter +
    " GROUP BY " +
    key;
  const check =
    "SELECT " +
    key +
    ", " +
    alias +
    " FROM " +
    destination +
    " WHERE " +
    filter;
  const sql =
    "INSERT INTO " +
    destination +
    ("version" in spec ? " (" + key + ", " + alias + ")" : "") +
    " " +
    query;
  const verify =
    "SELECT NOT EXISTS (" +
    query +
    " EXCEPT ALL " +
    check +
    ") AND NOT EXISTS (" +
    check +
    " EXCEPT ALL " +
    query +
    ") AS ok";
  if ("version" in spec)
    yield* planDefinition(
      yield* loadDefinition(name, spec, sql, verify),
      snapshot,
    );
  const fs = yield* FileSystem.FileSystem;
  const dir = resolve(root, "..", "backfills", name);
  if (yield* fs.exists(dir)) return yield* fault(name, "Job already exists.");
  yield* fs.makeDirectory(resolve(dir, ".."), { recursive: true });
  yield* fs.makeDirectory(dir);
  for (const [file, value] of [
    ["backfill.json", JSON.stringify(spec, null, 2)],
    ["backfill.sql", sql],
    ["verify.sql", verify],
  ] as const)
    yield* fs.writeFileString(resolve(dir, file), value + "\n", { flag: "wx" });
  return { dir, sql, verify, spec };
});
