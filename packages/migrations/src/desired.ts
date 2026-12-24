import { classifyMigration, editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { InvalidMigration } from "./changes.ts";
import {
  declaredViews,
  invokerViews,
  replacedIn,
  splice,
} from "./definition.ts";
import {
  declaredColumns,
  declaredParts,
  indexes,
  names,
  projections,
  storedColumns,
} from "./facts.ts";
import { verifiedChanges } from "./generate.ts";
import { hiddenReason, hidingValues, shownStatement } from "./hidden.ts";
import {
  activeTables,
  classify,
  rebuildsIn,
  type SingleStep,
} from "./model.ts";
import { differences, openReplay, type Snapshot } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";
import { groupsRows, validateReplay } from "./validate.ts";
import { createdBy, creates, destinationOf, objectOf } from "./objects.ts";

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
const onlyInNew = "A change to it runs only in a new database.";
const replaces = (view: string, table: string) =>
  `${view}: each refresh deletes all rows in ${table}, and the next one may now come sooner.`;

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
        createdBy(kind) !== "materialized view" &&
        dataImpact !== "none" &&
        !losses.some((loss) => /^\w+/.exec(loss)?.[0] === target),
    )
    .map(({ target, sql }) => target + ": rows can change with " + sql);
  return [...losses, ...dropped, ...others];
}

type Planned = readonly Pick<
  ReturnType<typeof classify>,
  "kind" | "target" | "sql" | "actions"
>[];
const single = (statements: Planned) =>
  statements.flatMap((statement) => statement.actions ?? [statement]);

/**
 * Tables, views, columns, indexes and projections that the planned statements
 * create. A column has the name that its statement declares. For a Nested one, no column is stored under
 * that name, but ClickHouse looks for it.
 */
const additions = Effect.fn("Schema.additions")(function* (
  statements: Planned,
  from: Snapshot,
  to: Snapshot,
) {
  const added: {
    table: string;
    column?: string;
    part?: "index" | "projection";
  }[] = to
    .filter(({ name }) => !from.some((table) => table.name === name))
    .map(({ name }) => ({ table: name }));
  const known = new Map(
    from.map(({ name, columns }) => [name, columns.map(([column]) => column)]),
  );
  for (const { kind, target, sql } of single(statements)) {
    const columns = known.get(target);
    // A later statement can drop this view, so it is not always in the result.
    if (
      kind === "ordinaryView" &&
      !columns &&
      !added.some(({ table }) => table === target)
    )
      added.push({ table: target });
    if (!columns) continue;
    if (kind === "addIndex" || kind === "addProjection") {
      const part = kind === "addIndex" ? "index" : "projection";
      const table = yield* parseSql(from.find((t) => t.name === target)!.sql);
      // The definitions themselves can have it, or drop it right before.
      const own = (part === "index" ? indexes : projections)(table);
      for (const column of declaredParts(yield* parseSql(sql)))
        if (!own.has(column)) added.push({ table: target, column, part });
    }
    if (kind !== "addColumn") continue;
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
 * These statements as `clickbox dev` sends them: without IF NOT EXISTS wherever
 * they create a table or view that the definitions did not have. ClickHouse then
 * refuses a name that somebody took after the plan was made. It would silently
 * keep their table, and a refreshable view could delete its rows.
 */
const createOnly = Effect.fn("Schema.createOnly")(function* (
  statements: Planned,
  from: Snapshot,
) {
  const objects = new Set(from.map(({ name }) => name));
  return yield* Effect.forEach(
    statements,
    Effect.fnUntraced(function* ({ kind, target, sql }) {
      if (kind === "dropView") objects.delete(target);
      const created = createdBy(kind);
      if (!created || created === "dictionary" || objects.has(target))
        return sql;
      objects.add(target);
      const tokens = yield* editorTokens(sql).pipe(Effect.orDie);
      const word = (i: number) => tokens[i]?.text.toUpperCase();
      const i = word(1) === "MATERIALIZED" ? 3 : 2;
      return word(i) === "IF" && word(i + 1) === "NOT"
        ? splice(sql, [tokens[i]!.begin, tokens[i + 3]!.begin], "")
        : sql;
    }),
  );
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
    const [step] = yield* parsed([{ path: yield* shownStatement(sql), sql }]);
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
 * The tables that these statements may only change because of their engine. The
 * live table must still have it.
 */
const engines = (statements: Planned, tables: Snapshot) => {
  const targets = new Set(
    single(statements)
      .filter(({ kind }) => typeof keepsRows[kind as Kind] === "object")
      .map(({ target }) => target),
  );
  return tables
    .filter(({ name }) => targets.has(name))
    .map(({ name, engine }) => ({ table: name, engine }));
};

/**
 * Why these statements could change rows in a merge. ClickHouse accepts them for
 * tables of any engine, and the planner has no opinion about that.
 */
const merges = Effect.fn("Schema.merges")(function* (
  statements: Planned,
  tables: Snapshot,
) {
  const found: string[] = [];
  for (const { kind, target, sql } of single(statements)) {
    const keeps = keepsRows[kind as Kind];
    const table = tables.find(({ name }) => name === target);
    if (typeof keeps !== "object" || !table) continue;
    const ast = yield* parseSql(table.sql);
    if (!keeps.includes(table.engine) || groupsRows(ast))
      found.push(`${target}: ${why(kind, yield* shownStatement(sql))}`);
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
    // As for a statement in a migration. A finer rule can come later.
    const dictionaries = differences(from, to).filter(({ name }) =>
      [...from, ...to].some(
        (t) => t.name === name && t.engine === "Dictionary",
      ),
    );
    if (dictionaries.length)
      return {
        safe: false as const,
        reasons: dictionaries.map(
          ({ name, before, after }) =>
            `${name}: ${before ? (after ? "this change to" : "removing") : "creating"} a dictionary runs only in a new database`,
        ),
      };
    // Both could have another key and still look the same.
    const written = (list: MigrationSteps, name: string) =>
      Effect.forEach(
        list.filter((step) => step.target === name),
        (step) => signature(step.sql),
      ).pipe(Effect.map((all) => all.join("\n")));
    for (const { name } of yield* hidingValues(to))
      if (
        from.some((t) => t.name === name) &&
        (yield* written(history, name)) !== (yield* written(wanted, name))
      )
        return {
          safe: false as const,
          reasons: [`${name}: ${hiddenReason(onlyInNew)}`],
        };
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
        invokerViews: yield* invokerViews(wanted),
        dropTable: gone
          .filter((t) => objectOf(t.engine) === "table")
          .map((t) => t.name),
        dropView: gone
          .filter((t) => objectOf(t.engine).endsWith("view"))
          .map((t) => t.name),
      },
      (steps, unapplied) => replay.at(steps, unapplied),
      onlyInNew,
      undefined,
      // A migration makes a new view wait for its schedule. Here it runs at
      // once, as it does when the whole database is created.
      (step) => {
        if (!creates(step, "materialized view")) return undefined;
        const last = wanted.findLast((s) => s.target === step.target);
        return last && creates(last, "materialized view")
          ? last.sql
          : undefined;
      },
    );
    const ordinary = new Set(
      [...from, ...to].filter((t) => t.engine === "View").map((t) => t.name),
    );
    const causes = [
      ...reasons(result.risks, result.changes, to, ordinary),
      ...(yield* merges(result.changes, from)),
    ];
    if (causes.length || result.destructive || result.rewrite)
      return {
        safe: false as const,
        reasons: causes.length ? causes : ["Rows would be lost or rewritten."],
      };
    const replaced = yield* replacedIn(to);
    const created = result.changes.filter(
      (change) => createdBy(change.kind) === "materialized view",
    );
    const statements = yield* createOnly(result.changes, from);
    return {
      safe: true as const,
      adds: yield* additions(result.changes, from, to),
      modifies: yield* modified(result.changes, from),
      engines: engines(result.changes, from),
      statements,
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
              ? [replaces(target, table)]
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
          .filter((view) => {
            const step = wanted.findLast(
              (step) =>
                step.target === view.target &&
                creates(step, "materialized view"),
            );
            return (
              !!step &&
              creates(step, "materialized view") &&
              !(step.kind === "view" && step.refresh)
            );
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

type Kind = SingleStep["kind"];
/**
 * Whether every row stays in place and keeps returning the same values, now and
 * after a merge, as long as the impact on the data is none. Where that depends
 * on the engine, this lists the engines for which it is certain. The design
 * notes for `clickbox dev` have the answer for each kind. Decide this for every
 * new kind: one that is not here does not compile, and would need a reset. A
 * setting needs one, because it can change what an engine does with rows. An
 * INSERT only adds rows. What the engine does with them later is the rule of
 * that table.
 */
const keepsRows: Readonly<Record<Kind, boolean | readonly string[]>> = {
  create: true,
  view: true,
  ordinaryView: true,
  insert: true,
  // These keep or remove a row as a whole. Others combine the columns of several
  // rows, so SummingMergeTree deletes a row whose only number is a new 0.
  addColumn: ["MergeTree", "ReplacingMergeTree"],
  addIndex: true,
  // ClickHouse does not merge parts with different projections, so an engine that
  // removes or combines rows when it merges would keep them.
  addProjection: ["MergeTree"],
  materializeProjection: ["MergeTree"],
  clearProjection: ["MergeTree"],
  dropIndex: true,
  dropProjection: ["MergeTree"],
  // A row from before the column has no value for it, only the default that
  // applies when it is read, until a merge stores that. So another default
  // changes some rows, and only merges decide which.
  modifyColumn: false,
  modifyCodec: true,
  commentColumn: true,
  modifyComment: true,
  modifyQuery: true,
  modifyRefresh: true,
  // The next merge would have deleted what has expired, and now keeps it.
  removeTTL: false,
  removeColumnTTL: false,
  modifyTTL: false,
  modifyColumnTTL: false,
  modifySetting: false,
  resetSetting: false,
  renameTable: false,
  renameColumn: false,
  exchangeTables: false,
  dropTable: false,
  dropColumn: false,
  // Except for an ordinary view, which holds nothing.
  dropView: false,
  // Only adoption writes one, so a database that is there already has it.
  storedView: false,
  // A dictionary holds no rows either. A finer rule can come later.
  dictionary: false,
  dropDictionary: false,
};
type Reviewed = Effect.Success<ReturnType<typeof validateReplay>>;
/** The kind of the first action that is not known to leave every row. */
const riskyKind = (step: MigrationSteps[number], reviewed: Reviewed) => {
  const { actions, ...whole } = classify(step, reviewed);
  if (
    !actions &&
    (reviewed.absent.has(step.path) || reviewed.ordinary.has(step.path))
  )
    return undefined;
  const engine = reviewed.engines.get(step.path) ?? "";
  return (actions ?? [whole]).find(({ kind, dataImpact }) => {
    const keeps = keepsRows[kind as Kind];
    const safe = typeof keeps === "object" ? keeps.includes(engine) : keeps;
    return !safe || dataImpact !== "none";
  })?.kind;
};
/** A file with several statements numbers them after a #. */
const file = (path: string) => path.split("#")[0]!.replace("../", "");
/** A kind as in SQL: `modifyColumnTTL` is MODIFY COLUMN TTL. */
const label = (kind: string) =>
  kind
    .replace(/^d(?=ictionary)/, "createD")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toUpperCase();
const why = (kind: string, shown: string) =>
  `this ${label(kind)} ${
    kind === "dropView"
      ? "removes a view"
      : /dictionary$/i.test(kind)
        ? "runs only in a new database"
        : kind.endsWith("Setting")
          ? "can change which rows the table keeps"
          : kind === "modifyColumn"
            ? "can change the values in local rows"
            : /^(add|materialize|clear)|^remove|^dropProjection/.test(kind)
              ? "can change what local rows return after a merge"
              : "can delete, move or rewrite local rows"
  }: ${shown}`;

/** Equal for two statements that differ only in comments, space or a `;`. */
const signature = (sql: string) =>
  editorTokens(sql).pipe(
    Effect.map((tokens) => {
      const texts = tokens.map(({ text }) => text);
      if (texts.at(-1) === ";") texts.pop();
      return JSON.stringify(texts);
    }),
    Effect.mapError(
      () => new InvalidMigration({ path: "a statement", reason: "Not SQL." }),
    ),
  );

/**
 * What happened to the first statement that is not as it was when it ran, or
 * nothing if there are only new ones at the end.
 */
const edit = Effect.fn("Schema.edit")(function* (
  before: readonly Definition[],
  after: readonly Definition[],
) {
  const done = yield* Effect.forEach(before, (s) => signature(s.sql));
  const all = yield* Effect.forEach(after, (s) => signature(s.sql));
  const at = done.findIndex((key, i) => key !== all[i]);
  if (at < 0) return undefined;
  const later = (list: readonly string[], key: string | undefined) =>
    key === undefined || list.includes(key, at + 1);
  const [{ path }, happened] = later(done, all[at])
    ? [before[at]!, "was removed after it ran here"]
    : all.length > done.length && later(all, done[at])
      ? [
          after[at]!,
          "is new, but comes before statements that already ran here",
        ]
      : [after[at]!, "was edited after it ran here"];
  const number = path.split("#")[1];
  return `${file(path)}${number ? `, statement ${Number(number)},` : ""} ${happened}.`;
});

/**
 * A table counts as empty in the migration that creates it. The first statements
 * already ran, so any table from there can have rows. The rest counts as one
 * migration, however the files divide it.
 *
 * A table with IF NOT EXISTS could be older in a deployment. Here nothing runs
 * if the user made a table of that name, and ClickHouse refuses one that comes
 * later. So the table is new, unless it is in the list.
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
 * How a disposable database that was built from one list of statements gets to
 * another. Only new statements at the end run, as `createOnly` has them. Nobody
 * can tell from the tables what an earlier statement did to the rows, so any
 * other difference needs a reset.
 */
export const migrationChanges = Effect.fn("Schema.migrationChanges")(
  function* (before: readonly Definition[], after: readonly Definition[]) {
    const edited = yield* edit(before, after);
    if (edited)
      return {
        safe: false as const,
        reasons: [edited],
        advice:
          "To keep them, undo this edit and add your change as a new statement at the end.",
      };
    const ran = before.length;
    const steps = yield* parsed(after);
    // Its first statement ran alone, so Clickbox no longer sees a whole rebuild.
    const partly = rebuildsIn(steps).find(
      (r) => steps.indexOf(r.create) < ran && steps.indexOf(r.copy) >= ran,
    );
    if (partly)
      return {
        safe: false as const,
        reasons: [
          `${file(partly.copy.path)}: this rebuild already created ${partly.fresh} here, and the rest runs only in a new database: ${yield* shownStatement(partly.copy.sql)}`,
        ],
      };
    const places = yield* placed(steps, ran);
    const reviewed = yield* review(steps, places);
    const fresh = steps
      .map((step, i) => ({ ...step, at: places[i]!.path }))
      .slice(ran);
    const texts = new Map(
      yield* Effect.forEach(fresh, (step) =>
        Effect.map(
          shownStatement(step.sql),
          (text) => [step.at, text] as const,
        ),
      ),
    );
    const risks = fresh.flatMap((step) => {
      const kind = riskyKind({ ...step, path: step.at }, reviewed);
      return kind
        ? [`${file(step.path)}: ${why(kind, texts.get(step.at)!)}`]
        : [];
    });
    if (risks.length) return { safe: false as const, reasons: risks };
    const replay = yield* openReplay();
    const from = yield* replay.at(steps.slice(0, ran));
    const planned = fresh.map((step) => classify(step));
    // The migrations never made what this drops, but the user may have.
    const needless = (step: (typeof fresh)[number]) =>
      reviewed.absent.has(step.at);
    const notes = fresh.flatMap((step) => {
      if (needless(step))
        return [
          `${file(step.path)}: not run, because ${step.kind.startsWith("drop") ? "no migration before it creates this" : "it changes nothing"}: ${texts.get(step.at)}`,
        ];
      if (
        creates(step, "materialized view") &&
        !(step.kind === "view" && step.refresh)
      )
        return [onlyNew(step.target)];
      if (reviewed.replacing.get(step.at)?.does !== "change")
        return (reviewed.notes.get(step.at) ?? []).map(
          (note) =>
            `${file(step.path)}: ${note.replace(
              /\b(?:before|new)\/(\d+)\b/g,
              (place, i) =>
                places[i]?.path === place ? file(steps[i]!.path) : place,
            )}`,
        );
      const view = steps.findLast(
        (s) => creates(s, "materialized view") && s.target === step.target,
      );
      return view && creates(view, "materialized view")
        ? [replaces(step.target, destinationOf(view))]
        : [];
    });
    const sent = fresh.filter((step) => !needless(step));
    return {
      safe: true as const,
      adds: yield* additions(planned, from, yield* replay.at(steps)),
      modifies: [],
      engines: engines(
        sent.map((step) => classify(step)),
        from,
      ),
      statements: (yield* createOnly(planned, from)).filter(
        (_, i) => !needless(fresh[i]!),
      ),
      views: sent
        .filter((step) => reviewed.ordinary.has(step.at))
        .map((step) => step.target),
      notes: [...new Set(notes)],
    };
  },
  Effect.scoped,
  Effect.catchIf(
    (error): error is InvalidMigration => error instanceof InvalidMigration,
    refused,
  ),
);
