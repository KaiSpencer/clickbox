import { classifyMigration } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { InvalidMigration } from "./changes.ts";
import { verifiedChanges } from "./generate.ts";
import { openReplay, type Snapshot } from "./schema.ts";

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
const isView = (table: Snapshot[number]) => table.engine === "MaterializedView";

/** Advice about migrations, which a database without any cannot follow. */
const plain = (reason: string) =>
  reason
    .replace("rebuild_required: ", "")
    .replace(/ Create a replacement and verify a backfill\.$/, "");

/**
 * Why a reset is needed. The planner also says what a migration would do to
 * rows that stay and when a new view would run. A reset does neither, so keep
 * only what is lost or rewritten.
 */
function reasons(
  risks: readonly string[],
  dropped: readonly string[],
  after: Snapshot,
) {
  const causes = [
    ...risks.filter((risk) =>
      /will be (lost|deleted|replaced)|: .* deletes |can rewrite stored data/.test(
        risk,
      ),
    ),
    ...dropped.map(
      (name) =>
        name +
        (after.some((t) => t.name === name)
          ? ": the view cannot change in place."
          : ": the view is no longer defined."),
    ),
  ];
  return causes.length ? causes : risks;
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
    if (
      result.destructive ||
      result.rewrite ||
      result.changes.some((change) => change.dataImpact !== "none")
    )
      return {
        safe: false as const,
        reasons: reasons(
          result.risks,
          result.changes
            .filter((change) => change.kind === "dropView")
            .map((change) => change.target),
          to,
        ),
      };
    const created = result.changes.filter((change) => change.kind === "view");
    return {
      safe: true as const,
      statements: result.changes.map((change) =>
        // A migration makes a new view wait for its schedule. Here it runs at
        // once, as it does when the whole database is created.
        change.kind === "view"
          ? wanted.find((step) => step.target === change.target)!.sql
          : change.sql,
      ),
      notes: [
        ...result.risks.filter(
          (note) => !created.some((v) => note.startsWith(v.target + ": ")),
        ),
        ...created
          .filter((view) =>
            wanted.some(
              (step) =>
                step.target === view.target &&
                step.kind === "view" &&
                !step.refresh,
            ),
          )
          .map((v) => v.target + ": only rows inserted from now on reach it."),
      ],
    };
  },
  Effect.scoped,
  Effect.catchIf(
    (error): error is InvalidMigration => error instanceof InvalidMigration,
    (error) =>
      Effect.succeed({
        safe: false as const,
        reasons: [error.path + ": " + plain(error.reason)],
      }),
  ),
);
