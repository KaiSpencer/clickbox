import { classifyMigration, editorTokens } from "@clickbox/core/lexer";
import { parseSql, upperKeywords } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { InvalidMigration } from "./changes.ts";
import {
  eagerView,
  losesBytes,
  replacedIn,
  splice,
  viewParts,
} from "./definition.ts";
import { declaredColumns, names, storedColumns } from "./facts.ts";
import { verifiedChanges } from "./generate.ts";
import { activeTables, classify } from "./model.ts";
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

const notText = (name: string) =>
  name +
  ": Clickbox cannot compare its definition, because it has bytes that are not UTF-8.";

/**
 * Tables and views whose statements changed and whose definition has bytes that
 * ClickHouse does not return as they are. A plan could miss a change to them or
 * write other bytes. After a rename, a table has statements under another name.
 */
const unreadable = Effect.fn("Schema.unreadable")(function* (
  before: MigrationSteps,
  after: MigrationSteps,
  tables: Snapshot,
) {
  const found = new Set<string>();
  const renamed = [...before, ...after].some(renames);
  for (const { name, sql } of tables) {
    if (!losesBytes(sql)) continue;
    const written = (steps: MigrationSteps) =>
      Effect.forEach(
        steps.filter((step) => renamed || step.target === name),
        (step) => signature(step.sql),
      ).pipe(Effect.map((list) => list.join()));
    if ((yield* written(before)) !== (yield* written(after))) found.add(name);
  }
  return [...found];
});

type Planned = readonly Pick<
  ReturnType<typeof classify>,
  "kind" | "target" | "sql" | "actions"
>[];
const single = (statements: Planned) =>
  statements.flatMap((statement) => statement.actions ?? [statement]);

/**
 * Tables, views and columns that the planned statements create. A column has the
 * name that its statement declares. For a Nested one, no column is stored under
 * that name, but ClickHouse looks for it.
 */
const additions = Effect.fn("Schema.additions")(function* (
  statements: Planned,
  from: Snapshot,
  to: Snapshot,
) {
  const added: { table: string; column?: string }[] = to
    .filter(({ name }) => !from.some((table) => table.name === name))
    .map(({ name }) => ({ table: name }));
  const known = new Map(
    from.map(({ name, columns }) => [name, columns.map(([column]) => column)]),
  );
  for (const { kind, target, sql } of single(statements)) {
    const columns = known.get(target);
    if (kind !== "addColumn" || !columns) continue;
    const ast = yield* parseSql(sql);
    // The definitions themselves skip it if they have it by then.
    const fresh = declaredColumns(ast).filter(
      (column) => !columns.some((name) => names(name, column)),
    );
    if (!fresh.length) continue;
    added.push(...fresh.map((column) => ({ table: target, column })));
    columns.push(...storedColumns(ast));
  }
  return added;
});

/**
 * The columns whose type these statements repeat, with the type that the plan
 * expects them to have. With another type, they could rewrite values.
 */
const modified = Effect.fn("Schema.modified")(function* (
  statements: Planned,
  from: Snapshot,
) {
  const found: { table: string; column: string; type: string }[] = [];
  for (const { kind, sql } of single(statements)) {
    if (kind !== "modifyColumn") continue;
    const [step] = yield* parsed([{ path: firstLine(sql), sql }]);
    if (step?.kind !== "modifyColumn" || !step.dataType) continue;
    const { target: table, column } = step;
    const type = from
      .find(({ name }) => name === table)
      ?.columns.find(([name]) => name === column)?.[1];
    if (type) found.push({ table, column, type });
  }
  return found;
});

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
    const unclear = yield* unreadable(history, wanted, [...from, ...to]);
    if (unclear.length)
      return { safe: false as const, reasons: unclear.map(notText) };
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
    // A migration makes a new view wait for its schedule. Here it runs at once,
    // as it does when the whole database is created.
    const statements = yield* Effect.forEach(
      result.changes,
      Effect.fn(function* ({ kind, target, sql }) {
        if (kind !== "view") return sql;
        const last = wanted.findLast((step) => step.target === target);
        if (last?.kind === "view") return last.sql;
        // A later statement changed it, so only the result has all of it.
        const view = wanted.findLast(
          (step) => step.target === target && step.kind === "view",
        );
        const waits = view && (yield* viewParts(view.sql))?.empty;
        return waits ? sql : yield* eagerView(sql);
      }),
    );
    return {
      safe: true as const,
      adds: yield* additions(result.changes, from, to),
      modifies: yield* modified(result.changes, from),
      statements,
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
 * is none. Any other kind counts as a risk, also one that is new to Clickbox. A
 * setting is one too, because it can change what an engine does with rows.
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

/**
 * Equal for two statements that differ only in comments, space, a `;` or the
 * case of a keyword.
 */
const signature = (sql: string) =>
  Effect.gen(function* () {
    const { sql: upper, rows } = yield* upperKeywords(sql);
    // The parser marks no keywords in rows. Elsewhere these can be names.
    const texts = (yield* editorTokens(upper)).map(({ text, begin }) =>
      begin >= rows && /^(null|true|false)$/i.test(text)
        ? text.toUpperCase()
        : text,
    );
    if (texts.at(-1) === ";") texts.pop();
    return JSON.stringify(texts);
  }).pipe(
    Effect.mapError(
      () => new InvalidMigration({ path: firstLine(sql), reason: "Not SQL." }),
    ),
  );

const renames = (step: MigrationSteps[number]) =>
  /^(renameTable|exchange)/.test(step.kind);

/**
 * A table counts as empty in the migration that creates it. The first statements
 * already ran, so any table from there can have rows. The rest counts as one
 * migration, however the files divide it.
 *
 * A table with IF NOT EXISTS could be older in a deployment. Here nothing runs
 * if the user made a table of that name, so it is new, unless it is in the list.
 */
const placed = Effect.fn("Schema.placed")(function* (
  steps: MigrationSteps,
  ran: number,
) {
  const places: MigrationSteps[number][] = [];
  for (const [i, step] of steps.entries()) {
    let { sql } = step;
    if (step.kind === "create" && !activeTables(places).has(step.target)) {
      const tokens = yield* editorTokens(sql).pipe(Effect.orDie);
      if (tokens[2]?.text.toUpperCase() === "IF")
        sql = splice(sql, [tokens[2].begin, tokens[5]!.begin], "");
    }
    places.push({ ...step, sql, path: (i < ran ? "before/" : "new/") + i });
  }
  return places;
});

/** Messages name the file, and not the place from above. */
const review = (steps: MigrationSteps, places: MigrationSteps) =>
  validateReplay(places).pipe(
    Effect.mapError((error) => {
      if (!(error instanceof InvalidMigration)) return error;
      const at = places.findIndex((step) => step.path === error.path);
      const { path } = steps[at] ?? error;
      return new InvalidMigration({ path, reason: error.reason });
    }),
  );

/**
 * The statements whose effect on rows a comparison of schemas does not show.
 * That effect depends on all definitions at that point: a default fills a column
 * that an INSERT leaves out, and a view passes its rows on. To follow the rows
 * would need every rule of ClickHouse, so this takes the whole schema.
 *
 * A view with REFRESH also adds rows when it is created, unless it is EMPTY. If
 * it replaces its table, no row depends on it for longer than until the next
 * refresh. So `first` only says whether it ran, by name and occurrence. A view
 * that the other list creates less often is new and can still run.
 */
const movesRows = Effect.fn("Schema.movesRows")(function* (
  steps: MigrationSteps,
  other: MigrationSteps,
) {
  const places = yield* placed(steps, 0);
  const reviewed = yield* review(steps, places);
  const replay = yield* openReplay();
  const found: { path: string; sql: string; key: string; on: string }[] = [];
  const first = new Map<string, { path: string; sql: string; runs: boolean }>();
  for (const [i, step] of steps.entries()) {
    const { path, sql } = step;
    const creates = (s: MigrationSteps[number]) =>
      s.kind === "view" && s.target === step.target;
    const time = steps.slice(0, i).filter(creates).length;
    const parts =
      creates(step) && other.filter(creates).length > time
        ? yield* viewParts(sql)
        : undefined;
    const runs = !!parts?.refresh && !parts.empty;
    if (parts?.replaces) {
      first.set(step.target + " " + time, { path, sql, runs });
      continue;
    }
    if (step.kind !== "insert" && !runs && keepsRows(places[i]!, reviewed))
      continue;
    found.push({
      path,
      sql,
      key: yield* signature(sql),
      on: JSON.stringify(yield* replay.at(steps.slice(0, i))),
    });
  }
  return { found, first };
  // Only one replay can be open at a time.
}, Effect.scoped);

/**
 * How a disposable database that was built from one list of migration statements
 * gets to another, like `inPlaceChanges`. Statements can move rows without a
 * trace in the schema, so what they do counts too, and not only the result.
 */
export const migrationChanges = Effect.fn("Schema.migrationChanges")(
  function* (
    before: readonly Definition[],
    after: readonly Definition[],
    /**
     * Each INSERT that ran here before schema/ took over for a while, and each
     * rename and view, which decide where its rows are now.
     */
    ran: readonly Definition[] = [],
  ) {
    const done = yield* Effect.forEach(before, (s) => signature(s.sql));
    const all = yield* Effect.forEach(after, (s) => signature(s.sql));
    const steps = yield* parsed(after);
    if (!done.every((key, i) => key === all[i])) {
      const base = yield* parsed(before);
      const { found: old, first } = yield* movesRows(base, steps);
      const { found: next, first: then } = yield* movesRows(steps, base);
      const refreshed = [...then].filter(
        ([key, { runs }]) => runs !== (first.get(key)?.runs ?? runs),
      );
      if (refreshed.length)
        return {
          safe: false as const,
          reasons: refreshed.map(
            ([, { path, sql, runs }]) =>
              `${file(path)}: this view ${runs ? "waited for its schedule here, but now it runs" : "ran here"} as soon as it is created${runs ? "" : ", but now it waits for its schedule"}: ${firstLine(sql)}`,
          ),
        };
      const keys = (list: typeof old) => list.map((step) => step.key);
      const effects = (list: typeof old) =>
        JSON.stringify(list.map(({ key, on }) => [key, on]));
      if (effects(old) === effects(next)) {
        // The bytes can also be gone from the result, but still be in rows.
        const unclear = next.filter(({ on }) => losesBytes(on));
        if (unclear.length)
          return {
            safe: false as const,
            reasons: unclear.map(
              ({ path, sql }) =>
                `${file(path)}: Clickbox cannot compare the tables before this, because a definition has bytes that are not UTF-8: ${firstLine(sql)}`,
            ),
          };
        const plan = yield* inPlaceChanges(before, after);
        if (!plan.safe) return plan;
        // The same kinds need a reset here as in a new migration.
        const risky: string[] = [];
        for (const sql of plan.statements) {
          const [step] = yield* parsed([{ path: "", sql }]);
          if (
            !(step!.kind === "alter" ? step!.actions : [step!]).every(
              ({ kind }) => harmless.has(kind),
            )
          )
            risky.push(
              "This can change what happens to local rows: " + firstLine(sql),
            );
        }
        return risky.length ? { safe: false as const, reasons: risky } : plan;
      }
      const only = (list: typeof old, other: typeof old, what: string) => {
        const left = keys(other);
        return list
          .filter((step) => {
            // The same statement can be there twice.
            const at = left.indexOf(step.key);
            if (at >= 0) left.splice(at, 1);
            return at < 0;
          })
          .map((step) => `${file(step.path)}: ${what}: ${firstLine(step.sql)}`);
      };
      const causes = [
        ...only(old, next, "this ran here and has changed or is gone"),
        ...only(next, old, "this did not run here in its place"),
      ];
      return {
        safe: false as const,
        reasons: causes.length
          ? causes
          : [
              "Statements that add, move or remove rows are in another order, or the tables and views before one of them have changed.",
            ],
      };
    }
    const places = yield* placed(steps, done.length);
    const reviewed = yield* review(steps, places);
    const fresh = steps
      .map((step, i) => ({ ...step, at: places[i]!.path }))
      .slice(done.length);
    const risky = fresh.filter(
      (step) =>
        step.kind !== "insert" &&
        !keepsRows({ ...step, path: step.at }, reviewed),
    );
    if (risky.length)
      return {
        safe: false as const,
        reasons: risky.map(
          ({ path, sql }) =>
            `${file(path)}: this can delete, move or rewrite local rows, or removes a view: ${firstLine(sql)}`,
        ),
      };
    // The same rows may be in this table already. With a rename or a view, they
    // can be in any table.
    const earlier = yield* parsed(ran);
    const anywhere =
      earlier.some((step) => step.kind !== "insert") ||
      steps.some((step) => step.kind === "view" || renames(step));
    const again = fresh.filter(
      (step) =>
        step.kind === "insert" &&
        earlier.length > 0 &&
        (anywhere || earlier.some((other) => other.target === step.target)),
    );
    if (again.length)
      return {
        safe: false as const,
        reasons: again.map(
          ({ path, sql }) =>
            `${file(path)}: an INSERT ran here before schema/ was used, so this can add the same rows again: ${firstLine(sql)}`,
        ),
      };
    const replay = yield* openReplay();
    const from = yield* replay.at(steps.slice(0, done.length));
    const planned = fresh.map((step) => classify(step));
    // The migrations never made what this drops, but the user may have.
    const needless = (step: (typeof fresh)[number]) =>
      reviewed.absent.has(step.at);
    const notes = fresh.flatMap((step) => {
      if (needless(step))
        return [
          `${file(step.path)}: not run, because no migration before it creates this: ${firstLine(step.sql)}`,
        ];
      if (step.kind === "view" && !step.refresh) return [onlyNew(step.target)];
      if (reviewed.replacing.get(step.at)?.does !== "change") return [];
      const view = steps.findLast(
        (s) => s.kind === "view" && s.target === step.target,
      );
      return view?.kind === "view"
        ? [replaces(step.target, view.destination)]
        : [];
    });
    return {
      safe: true as const,
      adds: yield* additions(planned, from, yield* replay.at(steps)),
      modifies: yield* modified(planned, from),
      statements: fresh
        .filter((step) => !needless(step))
        .map((step) => step.sql),
      notes: [...new Set(notes)],
    };
  },
  Effect.scoped,
  Effect.catchIf(
    (error): error is InvalidMigration => error instanceof InvalidMigration,
    refused,
  ),
);
