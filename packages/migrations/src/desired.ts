import { classifyMigration, editorTokens } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { InvalidMigration } from "./changes.ts";
import { replacedIn } from "./definition.ts";
import { verifiedChanges } from "./generate.ts";
import { classify } from "./model.ts";
import { openReplay, type Snapshot } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";
import { validateReplay } from "./validate.ts";

type Definition = { readonly path: string; readonly sql: string };

const parsed = (definitions: readonly Definition[]) =>
  Effect.forEach(definitions, ({ path, sql }) =>
    classifyMigration(sql).pipe(
      Effect.map((step) => ({ path, sql, ...step, digest: "" })),
      Effect.mapError(
        (reason) => new InvalidMigration({ path, reason: String(reason) }),
      ),
    ),
  );
const refused = (error: InvalidMigration) =>
  Effect.succeed({
    safe: false as const,
    reasons: [error.path + ": " + plain(error.reason)],
  });
const onlyNew = (view: string) =>
  view + ": only rows inserted from now on reach it.";
const replaces = (view: string, table: string) =>
  `${view}: each refresh deletes all rows in ${table}, and the next one may now come sooner.`;
const isView = (table: Snapshot[number]) => table.engine === "MaterializedView";

/** Advice about migrations, which a database without any cannot follow. */
const plain = (reason: string) =>
  reason
    .replace("rebuild_required: ", "")
    .replace(/ Create a replacement and verify a backfill\.$/, "");

/**
 * Why a reset is needed, or nothing if every row can stay. The planner also
 * says what a migration would do to rows that stay and when a new view would
 * run. A reset does neither, so keep only what is lost or rewritten.
 */
function reasons(
  risks: readonly string[],
  changes: readonly Pick<
    ReturnType<typeof classify>,
    "kind" | "target" | "sql" | "dataImpact"
  >[],
  after: Snapshot,
) {
  const losses = risks.filter((risk) =>
    /will be (lost|deleted|replaced)|: .* deletes |can rewrite stored data/.test(
      risk,
    ),
  );
  const dropped = changes
    .filter((change) => change.kind === "dropView")
    .map(
      ({ target }) =>
        target +
        (after.some((t) => t.name === target)
          ? ": the view cannot change in place."
          : ": the view is no longer defined."),
    );
  // In case the planner did not list it. It does know which table of a view
  // already has rows, while a single statement does not show that.
  const others = changes
    .filter(
      ({ kind, target, dataImpact }) =>
        kind !== "view" &&
        dataImpact !== "none" &&
        !losses.some((loss) => /^\w+/.exec(loss)?.[0] === target),
    )
    .map(({ target, sql }) => target + ": rows can change with " + sql);
  return [...losses, ...dropped, ...others];
}

/**
 * How a disposable database gets from one set of definitions to another without
 * losing or rewriting a row, or why it cannot. The definitions must be what one
 * server runs. Nothing here may reach a deployment.
 */
export const inPlaceChanges = Effect.fn("Schema.inPlaceChanges")(
  function* (before: readonly Definition[], after: readonly Definition[]) {
    const history = yield* parsed(before);
    const wanted = yield* parsed(after);
    const replay = yield* openReplay();
    const from = yield* replay.at(history);
    const to = yield* replay.at(wanted);
    const gone = from.filter((t) => !to.some((next) => next.name === t.name));
    const result = yield* verifiedChanges(
      history,
      from,
      to,
      {
        // Report a loss instead of refusing it, and take no rename for granted.
        preview: true,
        noRename: true,
        // A new query in a view leaves the stored results as they are.
        preserve: true,
        dropTable: gone.filter((t) => !isView(t)).map((t) => t.name),
        dropView: gone.filter(isView).map((t) => t.name),
      },
      (steps, unapplied) => replay.at(steps, unapplied),
    );
    const causes = reasons(result.risks, result.changes, to);
    if (causes.length || result.destructive || result.rewrite)
      return {
        safe: false as const,
        reasons: causes.length ? causes : ["Rows would be lost or rewritten."],
      };
    const replaced = yield* replacedIn(to);
    const created = result.changes.filter((change) => change.kind === "view");
    return {
      safe: true as const,
      statements: result.changes.map((change) =>
      // A migration makes a new view wait for its schedule. Here it runs at
      // once, as it does when the whole database is created.
      {
        const last = wanted.findLast((step) => step.target === change.target);
        return change.kind === "view" && last?.kind === "view"
          ? last.sql
          : change.sql;
      }),
      notes: [
        // Its table holds only the result of the view, and any refresh replaces
        // that. A reset would delete more, so say it instead of stopping.
        ...new Set(
          result.changes.flatMap(({ kind, target }) => {
            const table = replaced.get(target);
            return table && /^modify(Query|Refresh)$/.test(kind)
              ? [replaces(target, table)]
              : [];
          }),
        ),
        ...result.risks.filter(
          (note) => !created.some((v) => note.startsWith(v.target + ": ")),
        ),
        ...created
          .filter((view) => {
            const step = wanted.findLast(
              (step) => step.target === view.target && step.kind === "view",
            );
            return step?.kind === "view" && !step.refresh;
          })
          .map((v) => onlyNew(v.target)),
      ],
    };
  },
  Effect.scoped,
  Effect.catchIf(
    (error): error is InvalidMigration => error instanceof InvalidMigration,
    refused,
  ),
);

/**
 * Statements that leave every row in place, as long as their impact on the data
 * is none. Any other kind counts as a risk, also one that is new to Clickbox.
 */
const harmless = new Set<string>([
  "create",
  "view",
  "addColumn",
  "addIndex",
  "dropIndex",
  "modifyColumn",
  "modifyCodec",
  "commentColumn",
  "modifyComment",
  "modifySetting",
  "resetSetting",
  "removeTTL",
  "removeColumnTTL",
  "modifyQuery",
  "modifyRefresh",
]);
type Reviewed = Effect.Success<ReturnType<typeof validateReplay>>;
const keepsRows = (step: MigrationSteps[number], reviewed: Reviewed) => {
  const { actions, ...whole } = classify(step, reviewed);
  if (!actions && reviewed.absent.has(step.path)) return true;
  return (actions ?? [whole]).every(
    ({ kind, dataImpact }) => harmless.has(kind) && dataImpact === "none",
  );
};
/** A file with several statements numbers them after a #. */
const file = (path: string) => path.split("#")[0]!;
const firstLine = (sql: string) => sql.trim().split("\n")[0]!;

/** Equal for two statements that differ only in comments, space or a `;`. */
const signature = (sql: string) =>
  editorTokens(sql).pipe(
    Effect.map((tokens) => {
      const texts = tokens.map((token) => token.text);
      if (texts.at(-1) === ";") texts.pop();
      return JSON.stringify(texts);
    }),
    Effect.mapError(
      () => new InvalidMigration({ path: firstLine(sql), reason: "Not SQL." }),
    ),
  );

/**
 * The statements whose effect on rows a comparison of schemas does not show, and
 * the views that the rows of an INSERT pass through.
 */
const movesRows = Effect.fn("Schema.movesRows")(function* (
  steps: MigrationSteps,
) {
  const reviewed = yield* validateReplay(steps);
  const lastInsert = steps.findLastIndex((step) => step.kind === "insert");
  const found = steps.filter(
    (step, i) =>
      !keepsRows(step, reviewed) ||
      (i < lastInsert && /^(view|modifyQuery)$/.test(step.kind)),
  );
  return yield* Effect.forEach(found, ({ path, sql }) =>
    Effect.map(signature(sql), (key) => ({ path, sql, key })),
  );
});

/**
 * How a disposable database that was built from one list of migration statements
 * gets to another, like `inPlaceChanges`. Statements can move rows without a
 * trace in the schema, so what they do counts too, and not only the result.
 */
export const migrationChanges = Effect.fn("Schema.migrationChanges")(
  function* (before: readonly Definition[], after: readonly Definition[]) {
    const done = yield* Effect.forEach(before, (s) => signature(s.sql));
    const all = yield* Effect.forEach(after, (s) => signature(s.sql));
    const steps = yield* parsed(after);
    if (!done.every((key, i) => key === all[i])) {
      const old = yield* movesRows(yield* parsed(before));
      const next = yield* movesRows(steps);
      const keys = (list: typeof old) => list.map((step) => step.key);
      if (JSON.stringify(keys(old)) === JSON.stringify(keys(next)))
        return yield* inPlaceChanges(before, after);
      const only = (list: typeof old, other: typeof old, what: string) =>
        list
          .filter((step) => !keys(other).includes(step.key))
          .map((step) => `${file(step.path)}: ${what}: ${firstLine(step.sql)}`);
      const causes = [
        ...only(old, next, "this ran here and has changed or is gone"),
        ...only(next, old, "this did not run here in its place"),
      ];
      return {
        safe: false as const,
        reasons: causes.length
          ? causes
          : ["Statements that add, move or remove rows are in another order."],
      };
    }
    // Every table from before can have rows by now, even if it was created in
    // the same migration.
    const reviewed = yield* validateReplay(
      steps.map((step, i) => ({
        ...step,
        path: (i < done.length ? "before/" : "new/") + i,
      })),
    );
    const fresh = steps.slice(done.length);
    const risky = fresh.filter(
      (step, i) =>
        step.kind !== "insert" &&
        !keepsRows({ ...step, path: "new/" + (done.length + i) }, reviewed),
    );
    if (risky.length)
      return {
        safe: false as const,
        reasons: risky.map(
          ({ path, sql }) =>
            `${file(path)}: this can delete, move or rewrite local rows, or removes a view: ${firstLine(sql)}`,
        ),
      };
    const notes = fresh.flatMap((step, i) => {
      if (step.kind === "view" && !step.refresh) return [onlyNew(step.target)];
      const path = "new/" + (done.length + i);
      if (reviewed.replacing.get(path)?.does !== "change") return [];
      const view = steps.findLast(
        (s) => s.kind === "view" && s.target === step.target,
      );
      return view?.kind === "view"
        ? [replaces(step.target, view.destination)]
        : [];
    });
    return {
      safe: true as const,
      statements: fresh.map((step) => step.sql),
      notes: [...new Set(notes)],
    };
  },
  Effect.catchIf(
    (error): error is InvalidMigration => error instanceof InvalidMigration,
    refused,
  ),
);
