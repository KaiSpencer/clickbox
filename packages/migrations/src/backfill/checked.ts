import { classifyMigration, migrationStatements } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { definedViews, losesBytes } from "../definition.ts";
import {
  differences,
  fault,
  inspectAgainst,
  openReplay,
  type Snapshot,
} from "../schema.ts";
import type { MigrationSteps } from "../source.ts";
import { validateDeployment, validateReplay } from "../validate.ts";
import type { Checked } from "./ranges.ts";

type Tables = {
  readonly source: string;
  readonly destination: string;
  readonly requires?: string | undefined;
};

/** The definitions that `create` checked, or nothing if text can't show them. */
export function definitionsOf(
  { source, destination }: Tables,
  view: string,
  snapshot: Snapshot,
): Checked | undefined {
  const text = (name: string) => snapshot.find((t) => t.name === name)!.sql;
  const checked = {
    source: text(source),
    destination: text(destination),
    view: text(view),
  };
  return Object.values(checked).some(losesBytes) ? undefined : checked;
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
    // The journal knows this job, even if ClickHouse rejected its only batch.
    attempted: boolean,
  ) {
    const { source, destination, requires } = tables;
    const advice = started
      ? `The job has already copied rows. Restore the definition that the job was created for and resume, or inspect ${destination} and start over with an empty table and a new job.`
      : `${
          attempted
            ? `Create a new job with another name, because the history of ${name} belongs to this one, and delete backfills/${name}.`
            : `Delete backfills/${name} and create the job again.`
        } If you wrote or edited the job, compare it with the current definitions yourself and then remove "checked" from backfill.json.`;
    const unclear = (reason: string) =>
      fault(
        name,
        `Clickbox cannot compare the definitions in backfill.json with the current ones, so it does not know whether they changed. ${reason} ${advice}`,
      );
    if (Object.values(checked).some(losesBytes))
      return yield* unclear("They contain bytes that are not UTF-8.");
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
      current.view !== undefined &&
      !Object.values(current).some((sql) => losesBytes(sql!))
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
