import { contract, compare, inspect } from "@clickbox/analyzer/impact";
import type { Contract } from "@clickbox/analyzer/impact";
import { engineFor, openProject, Projects } from "@clickbox/analyzer/project";
import { classify } from "@clickbox/migrations/model";
import { review } from "@clickbox/migrations/review";
import { InvalidMigration, load } from "@clickbox/migrations/source";
import { validateDeployment } from "@clickbox/migrations/validate";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { existsSync, globSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { executeCommand } from "../command.ts";
import { discover, display, InputError, project } from "../discovery.ts";
import { range } from "../report.ts";
import { historyFaults } from "./history.ts";
import type { Finding, Report } from "./report.ts";
import { checkoutSql } from "./tree.ts";

type Target = ReturnType<typeof project>;

function queries(target: Target, benchmarks?: string) {
  let paths: string[];
  try {
    paths = discover(target, [], benchmarks);
  } catch (error) {
    // A project can hold a schema and no queries.
    if (error instanceof InputError && error.message.startsWith("No SQL files"))
      return new Map<string, string>();
    throw error;
  }
  return new Map(
    paths.map((path) => [
      display(target.root, path),
      readFileSync(path, "utf8"),
    ]),
  );
}

// Everything the schema of one commit says about its queries.
const inspectSide = Effect.fn("CI.side")(function* (
  target: Target,
  files: ReadonlyMap<string, string>,
) {
  const { root, migrations } = target;
  yield* openProject(
    root,
    join(root, "tsconfig.json"),
    migrations,
    existsSync(migrations) ? "history" : "desired",
  );
  const engine = yield* engineFor(root);
  const contracts = new Map<string, Contract>();
  for (const [file, sql] of files) {
    const result = yield* contract(sql).pipe(Effect.provideContext(engine));
    if (result.error?.code === "CB3002")
      return yield* Effect.fail(new Error(file + ": " + result.error.message));
    contracts.set(file, result);
  }
  const steps = (yield* Projects).sources(root);
  const state = yield* inspect(steps).pipe(Effect.provideContext(engine));
  return { ...state, contracts };
});

const only = (
  contracts: ReadonlyMap<string, Contract>,
  other: ReadonlyMap<string, Contract>,
) => new Map([...contracts].filter(([file]) => other.has(file)));

const describeError = (sql: string, error: NonNullable<Contract["error"]>) => {
  const at = error.span && range(sql, error.span).start;
  return (at ? at.line + ":" + at.column + " " : "") + error.message;
};

function fieldChanges(before: Contract, after: Contract) {
  const lines: string[] = [];
  for (const [key, label] of [
    ["params", "parameter"],
    ["row", "column"],
  ] as const) {
    const left = before[key] ?? [];
    const right = after[key] ?? [];
    for (const name of new Set([...left, ...right].map((f) => f.name))) {
      const a = left.find((f) => f.name === name);
      const b = right.find((f) => f.name === name);
      if (a?.sql === b?.sql) continue;
      const type = (f: typeof a) => (f ? f.sql + " (" + f.ts + ")" : "absent");
      lines.push(label + " " + name + " " + type(a) + " → " + type(b));
    }
  }
  return lines.length ? lines : ["The order of its columns changed."];
}

// Backfill jobs by the table they fill. A job file that cannot be read is
// reported by the backfill commands.
function backfillJobs(migrations: string) {
  const directory = resolve(migrations, "../backfills");
  const jobs = new Map<string, string>();
  for (const file of globSync("*/backfill.json", { cwd: directory }).sort())
    try {
      const { destination } = JSON.parse(
        readFileSync(join(directory, file), "utf8"),
      );
      if (typeof destination === "string") jobs.set(destination, dirname(file));
    } catch {
      continue;
    }
  return jobs;
}

export const collect = Effect.fn("CI.collect")(function* (
  target: Target,
  // Where the branch started, and its base branch now.
  { base, tip }: { base: string; tip: string },
  scratch: string,
  benchmarks?: string,
) {
  const report: Report = {
    version: 1,
    base,
    problems: [],
    reviews: [],
    schema: [],
    queries: { checked: 0, added: 0, removed: 0, changed: 0 },
    unchecked: [],
  };
  // One failing part must not hide what the others found.
  const attempt = <A, E, R>(
    part: string,
    effect: Effect.Effect<A, E, R>,
    invalid?: (error: InvalidMigration) => void,
  ) =>
    effect.pipe(
      Effect.map((value): A | undefined => value),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const error = Cause.squash(cause);
          if (invalid && error instanceof InvalidMigration) invalid(error);
          else
            report.unchecked.push({
              part,
              reason: error instanceof Error ? error.message : String(error),
              failed: true,
            });
          return undefined;
        }),
      ),
    );
  const managed = existsSync(target.migrations);

  const before = yield* attempt(
    "Comparison with the base commit",
    Effect.sync(() => {
      const at = checkoutSql(target.root, target.migrations, base, scratch);
      const migrations = at(target.migrations);
      const root = at(target.root);
      mkdirSync(root, { recursive: true });
      // The first migration of a project starts from an empty database.
      if (
        !existsSync(migrations) &&
        !existsSync(resolve(migrations, "../schema"))
      )
        mkdirSync(migrations, { recursive: true });
      return {
        ...target,
        root,
        migrations,
        // Later configuration can name files that did not exist yet.
        patterns: target.patterns && {
          ...target.patterns,
          files: target.patterns.files?.filter((f) =>
            existsSync(resolve(root, f)),
          ),
        },
      } satisfies Target;
    }),
  );

  if (managed) {
    const { CLICKBOX_URL: _, ...env } = process.env;
    // Replays the history and compares it with the saved schema.
    const check = yield* attempt(
      "Migrations",
      executeCommand({
        argv: ["migrate", "check", target.migrations, "--json"],
        cwd: target.root,
        env,
      }),
    );
    if (check?.exitCode)
      report.problems.push({
        kind: "migration",
        subject: display(target.root, target.migrations),
        message: "does not pass clickbox migrate check.",
        details: [String(JSON.parse(check.stdout).error)],
      });
  }

  const files = yield* attempt(
    "Queries",
    Effect.sync(() => queries(target, benchmarks)),
  );
  const after =
    files &&
    (yield* attempt("Queries", inspectSide(target, files), (error) => {
      // The migration check has already reported this.
      if (!report.problems.some((p) => p.kind === "migration"))
        report.problems.push({
          kind: "migration",
          subject: error.path,
          message: "is not valid.",
          details: [error.reason],
        });
      report.unchecked.push({
        part: "Queries",
        reason: "The schema is not valid.",
        failed: false,
      });
    }));
  const incomparable = () =>
    void report.unchecked.push({
      part: "Comparison with the base commit",
      reason: "The schema of the base commit is not valid.",
      failed: false,
    });
  const previous =
    before &&
    after &&
    (yield* attempt(
      "Comparison with the base commit",
      Effect.suspend(() => inspectSide(before, queries(before, benchmarks))),
      incomparable,
    ));

  if (after && files) {
    report.queries.checked = after.contracts.size;
    for (const [file, { error }] of after.contracts)
      if (error)
        report.problems.push({
          kind: "query",
          subject: file,
          message: "is not valid.",
          details: [describeError(files.get(file)!, error)],
          ...(previous?.contracts.get(file)?.error ? { existing: true } : {}),
        } satisfies Finding);
  }
  if (previous && after) {
    const impact = compare(
      "history",
      { ...previous, contracts: only(previous.contracts, after.contracts) },
      { ...after, contracts: only(after.contracts, previous.contracts) },
    );
    report.schema = impact.objects.map(({ name, status }) => ({
      name,
      status,
    }));
    report.queries.changed = impact.summary.changed;
    report.queries.added = after.contracts.size - impact.contracts.length;
    report.queries.removed = previous.contracts.size - impact.contracts.length;
    for (const c of impact.contracts)
      if (c.status === "changed")
        report.reviews.push({
          kind: "contract",
          subject: c.file,
          message: "has different types. Check the code that calls it.",
          details: fieldChanges(c.before, c.after),
        });
    for (const view of impact.views) {
      const review = view.after?.review.filter(
        (line) => !view.before?.review.includes(line),
      );
      if (review?.length)
        report.reviews.push({
          kind: "view",
          subject: view.name,
          message: "writes types that differ from its destination.",
          details: review,
        });
    }
    if (impact.limitations.length)
      report.reviews.push({
        kind: "view",
        subject: "materialized views",
        message: "could not all be checked. Review these by hand.",
        details: impact.limitations,
      });
  }

  // Invalid SQL is already a problem of the migration check.
  const steps = managed
    ? yield* attempt("Migration review", load(target.migrations), () => {})
    : undefined;
  const loadBase = (directory: string) =>
    existsSync(directory) ? load(directory) : Effect.succeed([]);
  const applied =
    steps &&
    before &&
    (yield* attempt("Migration review", loadBase(before.migrations), () => {
      if (!report.unchecked.length) incomparable();
    }));
  if (steps && applied && before) {
    const latest =
      tip === base
        ? applied
        : yield* attempt(
            "Migration order",
            Effect.suspend(() => {
              const directory = join(scratch, "tip");
              mkdirSync(directory);
              return loadBase(
                checkoutSql(
                  target.root,
                  target.migrations,
                  tip,
                  directory,
                )(target.migrations),
              );
            }),
            () =>
              report.unchecked.push({
                part: "Migration order",
                reason: "The migrations on the base branch are not valid.",
                failed: false,
              }),
          );
    for (const fault of historyFaults(applied, steps, latest ?? applied))
      report.problems.push({
        kind: "history",
        subject: fault.migration,
        message: fault.message,
      });
    const known = new Set(applied.map((s) => s.path.split("/")[0]));
    const pending = steps.filter((s) => !known.has(s.path.split("/")[0]));
    const views = yield* attempt(
      "Migration review",
      validateDeployment(steps),
      () => {},
    );
    const jobs = backfillJobs(target.migrations);
    for (const step of views ? pending : []) {
      const change = classify(step, views);
      const { warnings, backfill } = review(step, views!);
      const columns = [change, ...(change.actions ?? [])].flatMap((c) =>
        "column" in c && (c === change || c.dataImpact !== "none")
          ? [c.column]
          : [],
      );
      if (warnings.length || change.approval)
        report.reviews.push({
          kind:
            change.dataImpact === "destructive"
              ? "data-loss"
              : change.dataImpact === "rewrite"
                ? "rewrite"
                : "deploy",
          subject:
            change.target + (columns.length ? "." + columns.join(", ") : ""),
          message:
            warnings.join(" ") || "Deploying this needs explicit approval.",
        });
      // A table that this branch creates has no older rows.
      if (
        backfill &&
        (!previous || previous.tables.some((t) => t.name === backfill.source))
      ) {
        const job = jobs.get(backfill.destination);
        report.reviews.push({
          kind: "backfill",
          subject: step.target,
          message:
            "only processes new rows. Rows already in " +
            backfill.source +
            " do not reach " +
            backfill.destination +
            ". " +
            (job
              ? "The backfill job " + job + " fills that table."
              : "No backfill job fills that table."),
        });
      }
    }
  }
  return report;
});
