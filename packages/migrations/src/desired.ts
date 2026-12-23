import { classifyMigration } from "@clickbox/core/lexer";
import * as Effect from "effect/Effect";
import { InvalidMigration } from "./changes.ts";
import { isView } from "./catalog.ts";
import { declaredViews, replacedIn } from "./definition.ts";
import { verifiedChanges } from "./generate.ts";
import type { classify } from "./model.ts";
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
  // These hold no rows.
  ordinary: ReadonlySet<string>,
) {
  const losses = risks.filter((risk) =>
    /will be (lost|deleted|replaced)|: .* deletes |can rewrite stored data/.test(
      risk,
    ),
  );
  const dropped = changes
    .filter(
      (change) => change.kind === "dropView" && !ordinary.has(change.target),
    )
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
        declaredViews: yield* declaredViews(wanted),
        dropTable: gone.filter((t) => !isView(t.engine)).map((t) => t.name),
        dropView: gone.filter((t) => isView(t.engine)).map((t) => t.name),
      },
      (steps, unapplied) => replay.at(steps, unapplied),
    );
    const ordinary = new Set(
      [...from, ...to].filter((t) => t.engine === "View").map((t) => t.name),
    );
    const causes = reasons(result.risks, result.changes, to, ordinary);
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
        change.kind === "view"
          ? wanted.find((step) => step.target === change.target)!.sql
          : change.sql,
      ),
      // These statements delete whatever has the name of the view.
      views: result.changes
        .filter(
          ({ kind, target }) =>
            kind === "ordinaryView" ||
            (kind === "dropView" && ordinary.has(target)),
        )
        .map((change) => change.target),
      notes: [
        // Its table holds only the result of the view, and any refresh replaces
        // that. A reset would delete more, so say it instead of stopping.
        ...new Set(
          result.changes.flatMap(({ kind, target }) => {
            const table = replaced.get(target);
            return table && /^modify(Query|Refresh)$/.test(kind)
              ? [
                  `${target}: each refresh deletes all rows in ${table}, and the next one may now come sooner.`,
                ]
              : [];
          }),
        ),
        ...result.risks.filter(
          (note) =>
            !created.some((v) => note.startsWith(v.target + ": ")) &&
            // Nobody else reads the views of this database.
            ![...ordinary].some((name) => note.startsWith(name + ": ")),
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
