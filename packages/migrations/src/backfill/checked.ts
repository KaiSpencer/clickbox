import type { Database } from "@clickbox/core";
import { classifyMigration, migrationStatements } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { definedViews } from "../definition.ts";
import {
  differences,
  fault,
  inspectAgainst,
  openReplay,
  type Snapshot,
} from "../schema.ts";
import { MigrationJournal } from "../journal.ts";
import { newEvents, withoutRejections, type Event } from "../plan.ts";
import { load, type MigrationSteps } from "../source.ts";
import { validateDeployment, validateReplay } from "../validate.ts";
import type { Checked } from "./ranges.ts";

type Tables = {
  readonly source: string;
  readonly destination: string;
  readonly requires?: string | undefined;
};

/** The definitions that `create` checked. */
export function definitionsOf(
  { source, destination }: Tables,
  view: string,
  snapshot: Snapshot,
): Checked {
  const text = (name: string) => snapshot.find((t) => t.name === name)!.sql;
  return {
    source: text(source),
    destination: text(destination),
    view: text(view),
  };
}

// The job files can be edited, so admit the statements like a migration before
// any of them runs in the embedded engine.
const admit = Effect.fn("Backfill.admitDefinitions")(function* (
  name: string,
  { source, destination }: Tables,
  checked: Checked,
) {
  const steps: MigrationSteps = [];
  for (const key of ["source", "destination", "view"] as const) {
    const path = `backfills/${name}/backfill.json (${key})`;
    const refuse = (reason: string) => fault(path, reason);
    const statements = yield* migrationStatements(checked[key]).pipe(
      Effect.mapError(() => refuse("Cannot read this definition.")),
    );
    if (statements.length !== 1)
      return yield* refuse("Expected one CREATE statement.");
    const sql = statements[0]!;
    const step = {
      path,
      sql,
      digest: "",
      ...(yield* classifyMigration(sql).pipe(
        Effect.mapError(() => refuse("Cannot read this definition.")),
      )),
    };
    const expected =
      key === "view"
        ? step.kind === "view" &&
          !step.refresh &&
          step.destination === destination &&
          step.target !== source &&
          step.target !== destination
        : step.kind === "create" &&
          step.target === (key === "source" ? source : destination);
    if (!expected)
      return yield* refuse(
        key === "view"
          ? `Expected a view that writes to ${destination}.`
          : `Expected CREATE TABLE ${key === "source" ? source : destination}.`,
      );
    steps.push(step);
  }
  return { steps, view: steps[2]!.target };
});

const replay = Effect.fn("Backfill.replayDefinitions")(function* (
  name: string,
  tables: Tables,
  definitions: readonly Checked[],
) {
  const admitted = yield* Effect.forEach(definitions, (d) =>
    admit(name, tables, d),
  );
  for (const { steps } of admitted) {
    const edges = yield* validateReplay(steps);
    const { source } = edges.get(steps[2]!.path)!;
    if (source !== tables.source)
      return yield* fault(
        steps[2]!.path,
        `Expected a view that reads ${tables.source}.`,
      );
  }
  const engine = yield* openReplay();
  return yield* Effect.forEach(admitted, ({ steps }) => engine.at(steps));
}, Effect.scoped);

const list = (names: readonly string[]) =>
  names.length > 1
    ? names.slice(0, -1).join(", ") + " and " + names.at(-1)
    : names.join("");

/**
 * Stop a job whose view or tables changed since `create` checked them. The
 * expected snapshot is what the server has, because drift is refused first.
 * Returns the name of the view.
 */
export const compareDefinitions = Effect.fn("Backfill.compareDefinitions")(
  function* (
    name: string,
    tables: Tables,
    checked: Checked,
    expected: Snapshot,
    applied: MigrationSteps,
    // The journal's fingerprint covers the tables after the first batch.
    started: boolean,
  ) {
    const { source, destination, requires } = tables;
    const advice = started
      ? `The job has already copied rows. Restore the definition that the job was created for and resume, or inspect ${destination} and start over with an empty table and a new job.`
      : `Delete backfills/${name} and create the job again. If you wrote or edited the job, compare it with the current definitions yourself and then remove "checked" from backfill.json.`;
    const unclear = (reason: string) =>
      fault(
        name,
        `Clickbox cannot compare the definitions in backfill.json with the current ones, so it does not know whether they changed. ${reason} ${advice}`,
      );
    const now = (n: string) => expected.find((t) => t.name === n)?.sql;
    // Equal text needs no replay. The engine can print a name without the
    // quotes that admission needs, so don't admit it either.
    const same = expected.find(
      (t) => t.engine === "MaterializedView" && t.sql === checked.view,
    );
    if (
      same &&
      (started ||
        (now(source) === checked.source &&
          now(destination) === checked.destination))
    ) {
      const defined = (yield* definedViews(applied)).findLast(
        (s) => s.target === same.name,
      );
      const edges =
        defined && (yield* validateDeployment(applied)).get(defined.path);
      if (edges?.source !== source || edges.destination !== destination)
        return yield* unclear(
          `${same.name} is not a view from ${source} to ${destination}.`,
        );
      return same.name;
    }
    const { view } = yield* admit(name, tables, checked).pipe(
      Effect.mapError((e) => unclear(`${e.path}: ${e.reason}`)),
    );
    const names = started ? [view] : [source, destination, view];
    const pick = (snapshot: Snapshot) =>
      snapshot.filter((t) => names.includes(t.name));
    const stored = [
      { name: source, sql: checked.source },
      { name: destination, sql: checked.destination },
      { name: view, sql: checked.view },
    ].map((t) => ({ ...t, engine: "", columns: [] }));
    let changed = differences(pick(stored), pick(expected));
    const current = {
      source: now(source),
      destination: now(destination),
      view: now(view),
    };
    // Another version of the embedded engine can print the same definition
    // differently. Let this version print both.
    if (
      changed.length &&
      current.source !== undefined &&
      current.destination !== undefined &&
      current.view !== undefined
    ) {
      const [before, after] = yield* replay(name, tables, [
        checked,
        current as Checked,
      ]).pipe(
        Effect.mapError((e) =>
          unclear(
            "path" in e && "reason" in e
              ? `${e.path}: ${e.reason}`
              : "The embedded ClickHouse could not replay them.",
          ),
        ),
      );
      changed = differences(pick(before!), pick(after!));
    }
    if (changed.length) {
      const objects = names.filter((n) => changed.some((c) => c.name === n));
      const from = applied.findLastIndex((s) =>
        s.path.startsWith(requires + "/"),
      );
      const later = new Set(
        applied
          .slice(from + 1)
          .filter(
            (s) =>
              s.kind !== "insert" &&
              (objects.includes(s.target) ||
                ("to" in s && s.to !== undefined && objects.includes(s.to))),
          )
          .map((s) => s.path.split("/")[0]!),
      );
      return yield* fault(
        name,
        `${list(objects)} changed after this job was created${
          requires && from >= 0 && later.size ? `, in ${list([...later])}` : ""
        }. ${
          started
            ? ""
            : "The job can copy wrong rows now. This also happens on a new database if later migrations ran before the job. "
        }${advice}`,
      );
    }
    return view;
  },
);

/** Read the view again before a long run is recorded as verified. */
export const checkViewAfterRun = Effect.fn("Backfill.checkViewAfterRun")(
  function* (
    name: string,
    view: string,
    destination: string,
    expected: Snapshot,
    applied: MigrationSteps,
  ) {
    const only = new Set([view]);
    const before = expected.filter((t) => only.has(t.name));
    if (
      differences(before, yield* inspectAgainst(before, applied, only)).length
    )
      return yield* fault(
        name,
        `${view} changed while the job was running, so new rows and copied rows can follow different queries. Every batch is written, but the job is not recorded as verified. Restore the definition that the job was created for and resume, or inspect ${destination} and start over with an empty table and a new job.`,
      );
  },
);

// A migration can drop a column and add it back with the same definition. The
// tables then look the same, but rows that were copied before have other values.
// If the tables differ for good, the job needs verification anyway. In the middle
// of a migration they can differ and look the same again later.
export const checkMigrationsAfterRun = Effect.fn(
  "Backfill.checkMigrationsAfterRun",
)(function* (
  name: string,
  run: {
    readonly id: string;
    readonly root: string;
    readonly action: string;
    readonly migrationEvents: readonly Event[];
    readonly digest: string;
    /** The digest of the tables as they are now. */
    readonly digestNow: Effect.Effect<string, unknown, Database>;
  },
  tables: readonly (string | undefined)[],
) {
  const reverify = run.action === "reverify";
  const command = reverify ? "reverify" : "resume";
  const unverified =
    "Every batch is written, but the job is not recorded as verified.";
  const unreadable = (what: string) =>
    fault(
      name,
      `Cannot read ${what} again. ${unverified} Check migrate status, then ${command}. That inserts nothing again.`,
    );
  const migrations = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(run.id)),
  );
  const history = yield* migrations.read.pipe(
    Effect.mapError(() => unreadable("the migration journal")),
  );
  const attempts = new Set(history.map((e) => e.attempt));
  const known = new Set(run.migrationEvents.map((e) => e.attempt));
  // A journal that is gone reads as an empty one.
  if (!known.isSubsetOf(attempts))
    return yield* unreadable("the migration journal");
  const started = newEvents(history, known);
  if (!started.length) return;
  // The files can have changed since the run began. A migration that is not
  // among them, or has other SQL there, could have changed anything.
  const steps = yield* load(run.root).pipe(
    Effect.orElseSucceed((): MigrationSteps => []),
  );
  const key = (e: { path: string; digest: string }) => e.path + " " + e.digest;
  const files = new Set(steps.map(key));
  const relevant = steps.filter(
    (s) =>
      tables.includes(s.target) ||
      ((s.kind === "renameTable" || s.kind === "exchangeTables") &&
        tables.includes(s.to)),
  );
  const own = new Set(relevant.map(key));
  const affecting = started.filter(
    (e) => own.has(key(e)) || !files.has(key(e)),
  );
  if (!affecting.length) return;
  // Statements that can still follow: those of a migration that has started, and
  // those of the next ones. Apply stops at one that waits for a backfill.
  const running = new Set(started.map((e) => e.digest));
  const begun = new Set(withoutRejections(history).map((e) => e.digest));
  const gate = steps.findIndex((s) => s.requires && !begun.has(s.digest));
  const next = new Set(steps.slice(0, gate < 0 ? undefined : gate));
  const phases = (names: RegExp) => history.filter((e) => names.test(e.phase));
  const done = new Set(phases(/^(succeeded|verified)$/).map(key));
  // One of these covers a whole migration.
  const whole = new Set(phases(/^(adopted|accepted)$/).map((e) => e.digest));
  const unfinished =
    affecting.some((e) => !files.has(key(e))) ||
    relevant.some(
      (s) =>
        (running.has(s.digest) || next.has(s)) &&
        !whole.has(s.digest) &&
        !done.has(key(s)),
    );
  const now = yield* run.digestNow.pipe(
    Effect.mapError(() => unreadable("the tables of this job")),
  );
  const same = now === run.digest;
  // Verifying again costs nothing, and the tables can look the same as when the
  // job was verified first.
  if (!same && !unfinished && !reverify) return;
  const paths = [...new Set(affecting.map((e) => e.path))].join(", ");
  return yield* fault(
    name,
    [
      `A migration started while this job was running: ${paths}.`,
      unverified,
      "No copied rows are lost.",
      same
        ? "The job sees no difference in its tables, but values can differ, for example if a column was dropped and added again."
        : "The migration changed the tables of this job.",
      ...(unfinished
        ? [
            "It may not have finished, so let it finish first and check migrate status.",
          ]
        : []),
      "Clickbox can't tell whether earlier batches still fit. Compare the migration with the columns and the view that the job uses.",
      `If it changed none of their values, ${
        reverify || (same && !unfinished)
          ? ""
          : "restore the earlier schema if the tables still differ, then "
      }${command}. That repeats only the last check and inserts nothing again.`,
      "Otherwise start over with a new destination table and a new job.",
    ].join(" "),
  );
});
