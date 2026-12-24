import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parseExact, unmarked } from "@clickbox/core/exact";
import { needsTarget } from "@clickbox/core/lexer";
import {
  clausesOf,
  written as quoteNames,
  type Clause,
  describe,
  editorTokens,
  literalText,
  widening,
} from "./model.ts";
import {
  breaksView,
  columnUses,
  commentOf,
  comparable,
  declarations,
  indexes,
  keyColumns,
  names,
  projectionClause,
  projections,
  queryReads,
  readsOnly,
  readsOtherwise,
  renameBreaksView,
  storageOf,
  tableTTL,
  type Reads,
} from "./facts.ts";
import {
  emptyView,
  invoker,
  ordinaryParts,
  withSecurity,
  readSettings,
  replacedIn,
  viewParts,
  withoutColumns,
} from "./definition.ts";
import {
  materializedNote,
  materializedRuns,
  securityNote,
} from "./view-security.ts";
import {
  creationOrder,
  dictionaryOf,
  dictionarySource,
  ordered,
  usedDictionaries,
} from "./order.ts";
import type { DictionaryUses } from "./facts.ts";
import { takenAway } from "@clickbox/core/dictionary";
import { changedClauses } from "./rejection.ts";
import type { Snapshot } from "./catalog.ts";
import { objectOf, type ObjectKind } from "./objects.ts";

export class InvalidMigration extends Schema.TaggedError<InvalidMigration>()(
  "InvalidMigration",
  { path: Schema.String, reason: Schema.String },
) {
  // A name in a definition can have bytes that no text can hold.
  constructor(fields: { path: string; reason: string }) {
    super({ path: unmarked(fields.path), reason: unmarked(fields.reason) });
  }
  get file() {
    return this.path.replace(/#\d+$/, "");
  }
  get message() {
    return this.path + ": " + this.reason;
  }
}

export const fault = (path: string, reason: string) =>
  new InvalidMigration({ path, reason });
// Names what generation cannot change yet in an existing table, or nothing if
// the definitions cannot be read.
export const unsupportedChange = Effect.fn("Schema.unsupportedChange")(
  function* (before: string, after: string) {
    const [from, to] = yield* Effect.all([
      parseExact(before),
      parseExact(after),
    ]).pipe(Effect.orElseSucceed(() => [undefined, undefined]));
    const { fixed, changed } = changedClauses(from, to);
    return {
      fixed,
      reason: changed
        ? "Clickbox cannot change these clauses on an existing table yet: " +
          changed +
          ". It can add, drop and rename columns, add and drop indexes and projections, change TTLs, settings, codecs and comments, change literal defaults and widen integers."
        : undefined,
    };
  },
);
export type Options = {
  noRename?: boolean;
  rename?: string[];
  renameTable?: string[];
  dropTable?: string[];
  dropView?: string[];
  dropDictionary?: string[];
  rewrite?: boolean;
  destructive?: boolean;
  preserve?: boolean;
  // Where MODIFY QUERY goes among the changes to tables, or whether to drop and
  // create the view instead.
  views?: "last" | "first" | "replace";
  // Ordinary views to write with their columns, as their definitions do.
  declaredViews?: ReadonlySet<string>;
  // Ordinary views to drop and create, never with CREATE OR REPLACE VIEW.
  recreatedViews?: ReadonlySet<string>;
  // Ordinary views whose definitions say SQL SECURITY INVOKER.
  invokerViews?: ReadonlySet<string>;
  // Ordinary views to replace even if their definition stays the same.
  restatedViews?: ReadonlySet<string>;
  preview?: boolean;
  // Whether `rebuild create` can make a change that this plan cannot. It starts
  // from schema/, so it is no help against drift.
  rebuilds?: boolean;
  chooseRename?: (
    column: string,
    candidates: string[],
  ) => Effect.Effect<string | undefined, unknown>;
};
const identifier = /^[a-z_]\w*$/i;
// Unquoted, these names would read as a clause of ADD COLUMN.
const clauseName =
  /^(AFTER|ALIAS|ASYNC|CODEC|COLLATE|COMMENT|CONSTRAINT|DEFAULT|EPHEMERAL|FIRST|IF|INDEX|MATERIALIZED|NOT|NULL|PRIMARY|PROJECTION|SETTINGS|STATISTICS|TTL)$/i;
const quoted = (name: string) =>
  identifier.test(name) && !clauseName.test(name)
    ? name
    : "`" + unmarked(name) + "`";

const byHand = "Create a replacement and verify a backfill.";
const replaceWith = (
  { name, engine }: Snapshot[number],
  { rebuilds }: Options,
) =>
  rebuilds && engine === "MergeTree"
    ? `Run clickbox rebuild create ${name}, which writes the migration.`
    : byHand;

const described: { readonly [K in ObjectKind]: string } = {
  table: "a table",
  view: "an ordinary view",
  "materialized view": "a materialized view",
  dictionary: "a dictionary",
};
export const kindOf = (engine: string) => described[objectOf(engine)];

type Touched = {
  readonly table: string;
  readonly column?: string;
  readonly to?: string;
  readonly adds?: boolean;
};
// Replay refuses such a change while the view exists.
const inTheWay = (reads: Reads, { table, column, to, adds }: Touched) =>
  breaksView(readsOnly(reads), table, column, adds) ||
  (to !== undefined && renameBreaksView(readsOnly(reads), table, to));

export const readsOf = (view: Pick<Snapshot[number], "name" | "sql">) =>
  parseExact(view.sql).pipe(
    Effect.map((ast) => queryReads((ast as { select?: unknown }).select)),
    Effect.mapError(() => fault(view.name, "Cannot read this view.")),
  );

// The ordinary views that another definition replaces, and all that read them.
export const changedViews = Effect.fn("Schema.changedViews")(function* (
  before: Snapshot,
  after: Snapshot,
) {
  // A view that is missing leaves its readers broken until it is back.
  const changed = new Set(
    after
      .filter(
        (t) => t.engine === "View" && !before.some((o) => o.name === t.name),
      )
      .map((t) => t.name),
  );
  for (const view of yield* creationOrder(
    before.filter((t) => t.engine === "View"),
    ordered,
  )) {
    const next = after.find((t) => t.name === view.name);
    if (next?.engine !== "View") continue;
    if (
      next.sql !== view.sql ||
      [...(yield* readsOf(view)).tables].some((name) => changed.has(name))
    )
      changed.add(view.name);
  }
  return changed;
});

// The ordinary views that read, directly or not, something that may give them
// other types now: a changed view, or a table with a column of another type.
// Local replay cannot tell which types a view had or gets on a target with other
// settings, so its types do not count.
export const affectedReaders = Effect.fn("Schema.affectedReaders")(function* (
  before: Snapshot,
  after: Snapshot,
) {
  const changed = new Set(
    after
      .filter(({ name, engine, sql, columns }) => {
        const previous = before.find((t) => t.name === name);
        if (engine === "View") return previous?.sql !== sql;
        const old = new Map(previous?.columns);
        return columns.some(([c, type]) => old.has(c) && old.get(c) !== type);
      })
      .map((t) => t.name),
  );
  const readers = new Set<string>();
  for (const view of yield* creationOrder(
    after.filter((t) => t.engine === "View"),
    ordered,
  ))
    if (
      [...(yield* readsOf(view)).tables].some(
        (name) => changed.has(name) || readers.has(name),
      )
    )
      readers.add(view.name);
  return readers;
});

// What a changed dictionary has to wait for, and what has to wait for it.
const changedDictionary = Effect.fn("Schema.changedDictionary")(function* (
  name: string,
  before: Snapshot,
  after: Snapshot,
  formerly: ReadonlyMap<string, string>,
) {
  const [was, is] = yield* Effect.forEach([before, after], (tables) => {
    const { sql, columns } = tables.find((t) => t.name === name)!;
    return dictionaryOf(sql, new Map(columns));
  });
  if (!was || !is)
    return yield* fault(name, "Clickbox cannot read this dictionary.");
  const from = was.table;
  const to = is.table;
  if (from !== undefined && [...formerly.values()].includes(from))
    return yield* fault(
      name,
      `The dictionary reads ${from}, which is renamed, so CREATE OR REPLACE cannot change it in the same migration. Write a migration with DROP DICTIONARY, RENAME TABLE and CREATE DICTIONARY by hand.`,
    );
  // Whether the table changes a column that only one of the two reads.
  const edited = (
    table: string,
    reads: readonly string[],
    other: readonly string[],
  ) => {
    const [old, next] = [before, after].map(
      (tables) => new Map(tables.find((t) => t.name === table)?.columns),
    );
    return reads.some(
      (c) => !other.includes(c) && old!.get(c) !== next!.get(c),
    );
  };
  const same = from !== undefined && from === to;
  const lost = takenAway(was, is);
  const gained = takenAway(is, was);
  const touches = (
    { key, attributes }: ReturnType<typeof takenAway>,
    used: ReadonlySet<string> | undefined,
  ) => !!used && (key || [...used].some((a) => attributes.has(a)));
  return {
    // Tables whose edits come first, and those whose edits come after.
    first:
      to !== undefined && (!same || edited(to, is.columns, was.columns))
        ? (formerly.get(to) ?? to)
        : undefined,
    later:
      from !== undefined && (!same || edited(from, was.columns, is.columns))
        ? from
        : undefined,
    /** Whether an old definition uses something that goes away. */
    loses: (uses: DictionaryUses) => touches(lost, uses.get(name)),
    /** Whether a new definition uses something that was not there. */
    gains: (uses: DictionaryUses) => touches(gained, uses.get(name)),
  };
});
type Changed = Effect.Success<ReturnType<typeof changedDictionary>>;

type Edits = { readonly name: string; readonly sql: readonly string[] };
// Puts what happens to a dictionary between the changes to the table that it
// reads and those to the tables that use it. Without a new, a changed or a
// dropped one, the order stays as it is.
const aroundDictionaries = Effect.fn("Schema.aroundDictionaries")(function* (
  before: Snapshot,
  after: Snapshot,
  edits: readonly Edits[],
  // The old name of each renamed table. Its edits have that name.
  formerly: ReadonlyMap<string, string>,
  changed: ReadonlyMap<string, Changed>,
) {
  const isNew = (name: string, tables: Snapshot, others: Snapshot) =>
    tables.some((t) => t.name === name && t.engine === "Dictionary") &&
    !others.some((t) => t.name === name);
  const created = (name: string) => isNew(name, after, before);
  const dropped = (name: string) => isNew(name, before, after);
  if (
    !edits.some(
      ({ name }) => created(name) || dropped(name) || changed.has(name),
    )
  )
    return edits;
  const renamed = new Map([...formerly].map(([to, from]) => [from, to]));
  // By name, what has to come first.
  const first = new Map(edits.map(({ name }) => [name, new Set<string>()]));
  for (const { name } of edits) {
    const [was, is] = [name, renamed.get(name) ?? name].map(
      (name, i) => [before, after][i]!.find((t) => t.name === name)?.sql ?? "",
    ) as [string, string];
    const change = changed.get(name);
    if (change) {
      if (change.first !== undefined) first.get(name)!.add(change.first);
      if (change.later !== undefined) first.get(change.later)?.add(name);
      continue;
    }
    if (created(name)) {
      const source = yield* dictionarySource(is);
      if (source) first.get(name)!.add(formerly.get(source) ?? source);
      continue;
    }
    if (dropped(name)) {
      const source = yield* dictionarySource(was);
      if (source) first.get(source)?.add(name);
      continue;
    }
    const [old, next] = [
      yield* usedDictionaries(was),
      yield* usedDictionaries(is),
    ];
    for (const used of next.keys())
      if (created(used) || changed.get(used)?.gains(next))
        first.get(name)!.add(used);
    for (const used of old.keys())
      if (dropped(used) || changed.get(used)?.loses(old))
        first.get(used)?.add(name);
  }
  const sorted: Edits[] = [];
  const left = [...edits];
  while (left.length) {
    const next = left.findIndex(
      ({ name }) => !left.some((other) => first.get(name)!.has(other.name)),
    );
    if (next < 0)
      return yield* fault(
        left.map(({ name }) => name).join(", "),
        "Clickbox cannot put these changes in an order that works for the dictionaries among them. Undo one of them in schema/, generate a migration, then make that change and generate another.",
      );
    sorted.push(...left.splice(next, 1));
  }
  return sorted;
});

// What happens to the ordinary views of both snapshots. Each statement creates
// one view, and a view comes after the views that it reads.
const ordinaryChanges = Effect.fn("Schema.ordinaryChanges")(function* (
  before: Snapshot,
  after: Snapshot,
  touched: readonly Touched[],
  declared: ReadonlySet<string>,
  stated: ReadonlySet<string>,
  recreated: ReadonlySet<string>,
  restated: ReadonlySet<string>,
  // Whether it uses something that goes away before the views are replaced.
  inWay: (uses: DictionaryUses) => boolean,
) {
  const drops: string[] = [];
  const views: string[] = [];
  const warnings: string[] = [];
  const ordinary = (snapshot: Snapshot) =>
    creationOrder(
      snapshot.filter((t) => t.engine === "View"),
      ordered,
    );
  const old = yield* ordinary(before);
  const wanted = yield* ordinary(after);
  const dropped = new Set<string>();
  const readers = new Set<string>();
  for (const view of old) {
    const next = wanted.find((v) => v.name === view.name);
    const reads = yield* readsOf(view);
    if (
      !next ||
      recreated.has(view.name) ||
      inWay(yield* usedDictionaries(view.sql)) ||
      touched.some((change) => inTheWay(reads, change))
    ) {
      dropped.add(view.name);
      drops.unshift("DROP VIEW " + view.name + ";");
      warnings.push(
        view.name +
          (next
            ? ": the view is missing until it is created again, and queries that read it fail."
            : ": queries that read the view will fail."),
      );
    } else if (
      next.sql === view.sql &&
      (restated.has(view.name) ||
        [...reads.tables].some((source) => {
          const [was, is] = [old, wanted].map((views) =>
            views.find((v) => v.name === source)?.columns.map(([c]) => c),
          );
          return was && is && readsOtherwise(reads, source, was, is);
        }))
    )
      readers.add(view.name);
  }
  for (const view of wanted) {
    const previous = old.find((v) => v.name === view.name);
    const { name } = view;
    if (previous?.sql === view.sql && !readers.has(name) && !dropped.has(name))
      continue;
    const [was, is] = yield* Effect.all([
      previous ? ordinaryParts(previous.sql) : Effect.succeed(undefined),
      ordinaryParts(view.sql),
    ]);
    // A statement that takes a clause away has to say so.
    const explicit =
      is?.runs === invoker &&
      (stated.has(name) || (was && was.runs !== invoker));
    const full = explicit ? yield* withSecurity(view.sql, invoker) : view.sql;
    const sql = declared.has(name) ? full : yield* withoutColumns(full);
    const replaces = previous && !dropped.has(name);
    views.push(replaces ? sql.replace(/^CREATE /, "CREATE OR REPLACE ") : sql);
    const security = securityNote(
      name,
      was && (was.runs ?? "a clause that Clickbox cannot read"),
      is?.runs ?? invoker,
      (yield* readsOf(view)).tables,
    );
    if (security) warnings.push(name + ": " + security.text);
    if (!replaces) continue;
    warnings.push(
      name +
        (was?.select !== is?.select
          ? ": queries that read the view get the new result."
          : was?.rest.join(" ") !== is?.rest.join(" ")
            ? ": the view is replaced with the same query."
            : ": the view is replaced, so that it matches what it reads now."),
    );
  }
  return { drops, views, warnings };
});

export const changes = Effect.fn("Schema.changes")(function* (
  before: Snapshot,
  after: Snapshot,
  options: Options,
) {
  const drops: string[] = [],
    edits: string[] = [],
    views: string[] = [],
    queries: string[] = [],
    risks: string[] = [];
  const touched: Touched[] = [];
  const hints = new Set(options.rename);
  const warnings: string[] = [];
  const renames = new Map<string, string>(),
    destinations = new Set<string>(),
    formerly = new Map<string, string>();
  const deletions = new Set(options.dropTable);
  const requeried = new Set<string>();
  const retired = new Set(options.dropView);
  const unwanted = new Set(options.dropDictionary);
  // Where the edits of each object start.
  const starts: { name: string; at: number }[] = [];
  const retiredDictionaries: Snapshot[number][] = [];
  const replacedDictionaries: Snapshot[number][] = [];
  // A refresh can undo a change to the table that it replaces, so its view goes
  // before the change and comes back after it.
  const recreated = new Set<string>();
  for (const [name, table] of yield* replacedIn(before)) {
    const former = before.find((t) => t.name === table);
    if (former?.sql !== after.find((t) => t.name === table)?.sql)
      recreated.add(name);
  }
  const replaced = yield* replacedIn(after);
  let rewrite = false;
  if (
    deletions.size !== (options.dropTable?.length ?? 0) ||
    retired.size !== (options.dropView?.length ?? 0) ||
    unwanted.size !== (options.dropDictionary?.length ?? 0) ||
    hints.size !== (options.rename?.length ?? 0)
  )
    return yield* fault("generation", "Duplicate hints.");
  for (const hint of options.renameTable ?? []) {
    const [from, to, ...extra] = hint.split("=");
    if (
      !from ||
      !to ||
      !identifier.test(from) ||
      !identifier.test(to) ||
      extra.length ||
      renames.has(from) ||
      destinations.has(to) ||
      before.some((t) => t.name === to) ||
      after.some((t) => t.name === from) ||
      deletions.has(from)
    )
      return yield* fault(hint, "Invalid or conflicting table rename.");
    renames.set(from, to);
    destinations.add(to);
    formerly.set(to, from);
  }
  for (const previous of before) {
    const next = after.find((t) => t.name === previous.name);
    if (next?.sql === previous.sql && !recreated.has(previous.name)) continue;
    const name = previous.name;
    if (!identifier.test(name))
      return yield* fault(name, "Unsupported identifier.");
    if (previous.engine === "StoredView" && !next && retired.delete(name)) {
      risks.push(
        name + ": the view keeps its own rows, and all of them will be lost.",
      );
      // After the ordinary views that read it, like a table.
      starts.push({ name, at: edits.length });
      edits.push("DROP VIEW " + name + ";");
      touched.push({ table: name });
      continue;
    }
    if (previous.engine === "StoredView" || next?.engine === "StoredView")
      return yield* fault(
        name,
        previous.engine === "StoredView"
          ? `This materialized view keeps its own rows. ${next ? "Clickbox cannot change it. Undo the change to its definition." : `Restore its definition. To drop the view with all its rows, specify --drop-view ${name} explicitly.`}`
          : `Clickbox cannot turn this into a materialized view that keeps its own rows. ${needsTarget}.`,
      );
    if (previous.engine !== "Dictionary")
      starts.push({ name, at: edits.length });
    if (
      [previous.engine, next?.engine].some((e) =>
        /^(View|Dictionary)$/.test(e ?? ""),
      )
    ) {
      if (next && previous.engine !== next.engine)
        return yield* fault(
          name,
          `Clickbox cannot turn ${kindOf(previous.engine)} into ${kindOf(next.engine)} with the same name. Use another name, or remove ${name} in one migration and create it again in the next.`,
        );
      if (previous.engine === "Dictionary") {
        if (next) {
          replacedDictionaries.push(next);
          warnings.push(
            name +
              ": ClickHouse has to load the dictionary again. Stored rows keep the values that were looked up when they were inserted.",
          );
          continue;
        }
        if (!unwanted.delete(name))
          return yield* fault(
            name,
            "Refusing automatic dictionary deletion. Specify --drop-dictionary name explicitly.",
          );
        retiredDictionaries.push(previous);
        warnings.push(
          name + ": queries that use the dictionary fail once it is gone.",
        );
        continue;
      }
      // A missing file alone never removes a view.
      if (!next && !retired.delete(name))
        return yield* fault(
          name,
          "Refusing automatic view deletion. Specify --drop-view name explicitly.",
        );
      continue;
    }
    if (objectOf(previous.engine) === "materialized view") {
      const from = yield* viewParts(previous.sql);
      const to = next && (yield* viewParts(next.sql));
      const sameHead =
        !!from && !!to && from.head.join(" ") === to.head.join(" ");
      const reschedules =
        !!from?.refresh && !!to?.refresh && from.schedule !== to.schedule;
      const requeries = from?.select !== to?.select;
      const inPlace =
        sameHead &&
        options.views !== "replace" &&
        !recreated.has(name) &&
        !from.refresh === !to.refresh &&
        // ClickHouse cannot change APPEND in place.
        from.replaces === to.replaces &&
        // MODIFY QUERY infers the columns. If only they differ, one side
        // declares them, and that is a change to the view itself.
        (requeries ||
          (reschedules &&
            JSON.stringify(from.columns) === JSON.stringify(to.columns)));
      // The next refresh leaves no results of the old query.
      if (
        next &&
        !to?.replaces &&
        !options.preserve &&
        !(inPlace && !requeries)
      )
        return yield* fault(
          name,
          "View transformation changed. Review historical results and use --preserve-history or create a side-by-side view.",
        );
      // A missing file alone never removes a view, as for tables below.
      if (!next && !retired.delete(name))
        return yield* fault(
          name,
          "Refusing automatic view deletion. Specify --drop-view name explicitly.",
        );
      if (inPlace) {
        if (reschedules) {
          edits.push("ALTER TABLE " + name + " MODIFY " + to.refresh + ";");
          warnings.push(name + ": the view follows the new schedule.");
        }
        requeried.add(name);
        if (!requeries) continue;
        const query = quoteNames(
          Buffer.from(to.select),
          yield* editorTokens(to.select),
        );
        queries.push("ALTER TABLE " + name + " MODIFY QUERY " + query + ";");
        warnings.push(
          name +
            (to.replaces
              ? ": the next refresh replaces the rows using the new query."
              : to.refresh
                ? ": the next refresh uses the new query. Existing results remain unchanged."
                : ": only rows inserted later use the new query. Existing results remain unchanged."),
        );
        continue;
      }
      drops.push("DROP VIEW " + name + ";");
      risks.push(
        name +
          (to?.replaces
            ? ": the view is dropped and created again."
            : next && !(from?.refresh && to?.refresh)
              ? ": view replacement requires paused ingestion. Existing results remain unchanged."
              : from?.replaces && next
                ? ": the view is dropped and created again. Existing rows remain, and later ones are added to them."
                : from?.replaces
                  ? ": the table keeps the rows of the last refresh."
                  : from?.refresh && next
                    ? ": the view is dropped and created again. Existing results remain unchanged."
                    : from?.refresh
                      ? ": the view stops adding rows to its table. Existing results remain unchanged."
                      : ": new source rows will no longer reach the destination. Existing results remain unchanged."),
      );
      continue;
    }
    if (!next && deletions.delete(name)) {
      risks.push(name + ": all stored rows will be lost.");
      edits.push("DROP TABLE " + name + ";");
      touched.push({ table: name });
      continue;
    }
    const to = renames.get(name);
    if (to) {
      const target = after.find((t) => t.name === to);
      const other =
        target && (yield* unsupportedChange(previous.sql, target.sql));
      if (
        !target ||
        target.engine !== previous.engine ||
        target.sql.slice(target.sql.indexOf("(")) !==
          previous.sql.slice(previous.sql.indexOf("("))
      )
        return yield* fault(
          name,
          "Rename requires an unchanged table definition. Apply edits separately." +
            (other?.reason ? " " + other.reason : ""),
        );
      renames.delete(name);
      warnings.push(name + ": old table references will break.");
      edits.push("RENAME TABLE " + name + " TO " + to + ";");
      touched.push({ table: name });
      continue;
    }
    if (!next)
      return yield* fault(
        name,
        "Refusing automatic table deletion. Specify --rename-table old=new or --drop-table name explicitly.",
      );
    if (previous.engine !== next.engine)
      return yield* fault(
        name,
        "rebuild_required: engine " +
          previous.engine +
          " to " +
          next.engine +
          ". " +
          byHand,
      );
    const old = describe(yield* editorTokens(previous.sql)),
      desired = describe(yield* editorTokens(next.sql));
    const unsupported = yield* unsupportedChange(previous.sql, next.sql);
    // A renamed column also changes the clauses that use it. Replaying the
    // candidate then decides.
    const renaming = [...hints].some((h) => h.startsWith(name + "."));
    if (old.storage !== desired.storage && !(renaming && !unsupported.fixed))
      return yield* fault(
        name,
        (!unsupported.fixed && unsupported.reason) ||
          "rebuild_required: " +
            old.storage +
            " → " +
            desired.storage +
            ". " +
            replaceWith(previous, options),
      );
    if (unsupported.fixed && old.storage === desired.storage)
      return yield* fault(
        name,
        "rebuild_required: " +
          unsupported.fixed +
          " can only be set when a table is created. " +
          replaceWith(previous, options),
      );
    const ast = yield* parseExact(previous.sql).pipe(
      Effect.mapError(() => fault(name, "Cannot verify key dependencies.")),
    );
    if (typeof ast !== "object" || !("storage" in ast))
      return yield* fault(name, "Cannot verify table engine.");
    const written = clausesOf(next.sql, yield* editorTokens(next.sql));
    const former = clausesOf(previous.sql, yield* editorTokens(previous.sql));
    const definition = yield* parseExact(next.sql).pipe(
      Effect.mapError(() => fault(name, "Cannot verify the new definition.")),
    );
    const formerUses = columnUses(ast);
    // Statements that must come before the changes to columns.
    const early: string[] = [];
    const dropped = new Set<string>();
    const firstEdit = edits.length;
    const renamed = new Map<string, string>();
    const keys = keyColumns(ast.storage);
    const oldCols = new Map(previous.columns),
      newCols = new Map(next.columns);
    const removed = previous.columns.filter(([c]) => !newCols.has(c));
    const added = new Map(next.columns.filter(([c]) => !oldCols.has(c)));
    for (const [c, type] of previous.columns) {
      const dest = newCols.get(c),
        was = old.defaults.get(unmarked(c)),
        value = desired.defaults.get(unmarked(c));
      if (
        [...keys].some((key) => names(key, c)) &&
        (type !== dest || was !== value)
      )
        return yield* fault(
          name + "." + c,
          "rebuild_required: key column changed. " +
            (dest !== undefined &&
            dest !== type &&
            was === value &&
            widening(type, dest)
              ? replaceWith(previous, options)
              : byHand),
        );
      if (dest === type && was === value) continue;
      if (!identifier.test(c))
        return yield* fault(name + "." + c, "Unsupported column identifier.");
      if (!dest) continue;
      const alter = "ALTER TABLE " + name + " MODIFY COLUMN " + c + " ";
      if (value !== undefined && was !== value && !literalText.test(value))
        return yield* fault(
          name + "." + c,
          "Clickbox can only change a DEFAULT to a quoted string or an integer.",
        );
      if (dest !== type) {
        if (
          previous.engine !== "MergeTree" ||
          !widening(type, dest) ||
          was !== value
        )
          return yield* fault(
            name + "." + c,
            previous.engine.startsWith("Replicated")
              ? "Clickbox cannot change the type of a column in a replicated table yet. Add a column with the new type instead."
              : "Type changes require a separate lossless widening or a replacement column and verified backfill.",
          );
        rewrite = true;
        warnings.push(
          name +
            "." +
            c +
            ": " +
            type +
            " → " +
            dest +
            " can rewrite stored data and change query results.",
        );
      } else
        warnings.push(
          name +
            "." +
            c +
            ": changed default may affect historical rows without stored values.",
        );
      edits.push(
        alter +
          (was !== undefined && value === undefined
            ? "REMOVE DEFAULT"
            : dest +
              // A type change keeps the default, which can be an expression.
              (value === undefined || !literalText.test(value)
                ? ""
                : " DEFAULT " + value)) +
          ";",
      );
    }
    for (const [c, type] of removed) {
      const prefix = name + "." + c + "=";
      let hint = [...hints].find((h) => h.startsWith(prefix));
      if (!hint && !options.noRename && options.chooseRename) {
        const candidates = [...added]
          .filter(([, t]) => t === type)
          .map(([n]) => n);
        const choose = options.chooseRename;
        if (candidates.length) {
          const answer = yield* choose(name + "." + c, candidates).pipe(
            Effect.mapError(() => fault(name, "Rename cancelled.")),
          );
          if (answer) hint = prefix + answer;
        }
      }
      if (hint) {
        const dest = hint
          .slice(prefix.length)
          .replace(new RegExp("^" + name + "\\."), "");
        if (!identifier.test(dest) || added.get(dest) !== type)
          return yield* fault(
            hint,
            "Rename requires a new column of the same type.",
          );
        hints.delete(hint);
        added.delete(dest);
        renamed.set(c, dest);
        touched.push({ table: name, column: c, to: dest });
        edits.push(
          "ALTER TABLE " + name + " RENAME COLUMN " + c + " TO " + dest + ";",
        );
      } else {
        const candidate = [...added].find(([, t]) => t === type);
        if (candidate && !options.noRename)
          return yield* fault(
            name + "." + c,
            "Possible rename. Specify --rename " +
              prefix +
              candidate[0] +
              " or use --no-rename to drop and add.",
          );
        risks.push(name + "." + c + ": stored values will be lost.");
        dropped.add(c);
      }
    }
    // A column goes after the columns that use it.
    while (dropped.size) {
      const c =
        [...dropped].find(
          (k) =>
            !formerUses.some(
              ({ owner, columns }) =>
                owner &&
                owner !== k &&
                dropped.has(owner) &&
                [...columns].some((used) => names(used, k)),
            ),
        ) ?? [...dropped][0]!;
      dropped.delete(c);
      edits.push("ALTER TABLE " + name + " DROP COLUMN " + c + ";");
      touched.push({ table: name, column: c });
    }
    const uses = columnUses(definition);
    // A new column can only use columns that are already there.
    const waits = (c: string) =>
      uses.some(
        ({ owner, columns }) =>
          owner === c &&
          [...columns].some((used) =>
            [...added.keys()].some(
              (other) => other !== c && names(used, other),
            ),
          ),
      );
    while (added.size) {
      const c =
        [...added.keys()].find((k) => !waits(k)) ?? [...added.keys()][0]!;
      const index = next.columns.findIndex(([k]) => k === c);
      added.delete(c);
      const present = ([k]: readonly [string, string]) => !added.has(k);
      const anchor = next.columns.slice(0, index).findLast(present)?.[0];
      const last = !next.columns.slice(index + 1).some(present);
      touched.push({ table: name, column: c, adds: true });
      const declared = written.columns.get(unmarked(c));
      if (!declared || [c, anchor ?? ""].some((n) => /[`\\]/.test(n)))
        return yield* fault(name, "Unsupported column identifier.");
      const clauses = declarations(definition).find(
        (column) => column.name === c,
      );
      const kind = String(clauses?.default_specifier ?? "");
      if (["DEFAULT", "MATERIALIZED"].includes(kind))
        warnings.push(
          name + "." + c + ": historical rows may read the default.",
        );
      if (clauses?.ttl)
        warnings.push(
          name +
            "." +
            c +
            ": ClickHouse replaces expired values with the column's default.",
        );
      edits.push(
        "ALTER TABLE " +
          name +
          " ADD COLUMN " +
          quoted(c) +
          " " +
          declared.sql +
          // EPHEMERAL would read AFTER or FIRST as its expression.
          (!last && kind === "EPHEMERAL" && /\bEPHEMERAL$/.test(declared.sql)
            ? " COMMENT ''"
            : "") +
          (last ? "" : anchor ? " AFTER " + quoted(anchor) : " FIRST") +
          ";",
      );
    }
    // Renaming a column renames it in every index.
    const had = indexes(ast, renamed);
    const wants = indexes(definition);
    // An index that goes away can use a column that a later statement changes.
    const gone = [...had.keys()].filter(
      (k) =>
        had.get(k) !== wants.get(k) ||
        former.indexes.get(unmarked(k))?.numbers !==
          written.indexes.get(unmarked(k))?.numbers,
    );
    if (gone.some((k) => /[`\\]/.test(k)))
      return yield* fault(name, "Unsupported index identifier.");
    const kept = new Set([...had.keys()].filter((k) => !gone.includes(k)));
    early.push(
      ...gone.map(
        (k) => "ALTER TABLE " + name + " DROP INDEX " + quoted(k) + ";",
      ),
    );
    for (const k of gone)
      warnings.push(
        name + "." + k + ": queries may be slower without the index.",
      );
    const order = [...wants.keys()];
    for (const [i, k] of order.entries()) {
      if (kept.has(k)) continue;
      const declared = written.indexes.get(unmarked(k));
      const anchor = order[i - 1];
      if (!declared || [k, anchor ?? ""].some((n) => /[`\\]/.test(n)))
        return yield* fault(name, "Unsupported index identifier.");
      const last = !order.slice(i + 1).some((other) => kept.has(other));
      kept.add(k);
      warnings.push(
        name + "." + k + ": the index covers only new and merged rows.",
      );
      edits.push(
        "ALTER TABLE " +
          name +
          " ADD INDEX " +
          quoted(k) +
          " " +
          declared.sql +
          (last ? "" : anchor ? " AFTER " + quoted(anchor) : " FIRST") +
          ";",
      );
    }
    // ClickHouse renames no column that a projection uses, and SELECT * uses all
    // of them. So such a projection has to go first and come back.
    const hadProjections = projections(ast);
    const wantsProjections = projections(definition);
    const formerOrder = [...hadProjections.keys()];
    const outdated = new Set(
      formerOrder.filter(
        (k) =>
          hadProjections.get(k) !== wantsProjections.get(k) ||
          former.projections.get(unmarked(k))?.numbers !==
            written.projections.get(unmarked(k))?.numbers ||
          (renamed.size > 0 &&
            formerUses.some(
              (use) => use.clause === projectionClause(k) && use.star,
            )),
      ),
    );
    // Only a new one can get another position.
    let latest = -1;
    for (const k of wantsProjections.keys()) {
      const at = formerOrder.indexOf(k);
      if (at < 0 || outdated.has(k)) continue;
      if (at < latest) outdated.add(k);
      else latest = at;
    }
    const goneProjections = formerOrder.filter((k) => outdated.has(k));
    if (goneProjections.some((k) => /[`\\]/.test(k)))
      return yield* fault(name, "Unsupported projection identifier.");
    early.push(
      ...goneProjections.map(
        (k) => "ALTER TABLE " + name + " DROP PROJECTION " + quoted(k) + ";",
      ),
    );
    // After the settings, which decide whether the table can have one.
    const newProjections: string[] = [];
    const keptProjections = new Set(
      formerOrder.filter((k) => !outdated.has(k)),
    );
    const projectionOrder = [...wantsProjections.keys()];
    for (const [i, k] of projectionOrder.entries()) {
      if (keptProjections.has(k)) continue;
      const declared = written.projections.get(unmarked(k));
      const anchor = projectionOrder[i - 1];
      if (!declared || [k, anchor ?? ""].some((n) => /[`\\]/.test(n)))
        return yield* fault(name, "Unsupported projection identifier.");
      const last = !projectionOrder
        .slice(i + 1)
        .some((other) => keptProjections.has(other));
      keptProjections.add(k);
      newProjections.push(
        "ALTER TABLE " +
          name +
          " ADD PROJECTION " +
          quoted(k) +
          " " +
          declared.sql +
          (last ? "" : anchor ? " AFTER " + quoted(anchor) : " FIRST") +
          ";",
      );
    }
    const [hadSettings, wantsSettings] = yield* Effect.all([
      readSettings(previous.sql),
      readSettings(next.sql),
    ]);
    const set = [...wantsSettings].filter(
      ([k, { value }]) => hadSettings.get(k)?.value !== value,
    );
    const reset = [...hadSettings.keys()].filter((k) => !wantsSettings.has(k));
    if (reset.length && previous.engine === "Memory")
      return yield* fault(
        name,
        "ClickHouse cannot reset the settings of a Memory table (" +
          reset.join(", ") +
          "). Set each one to its default instead.",
      );
    if (set.length && previous.engine === "Memory")
      risks.push(
        name +
          ": changing a setting of a Memory table deletes the rows beyond its limits.",
      );
    if (reset.length)
      warnings.push(
        name + ": resetting a table setting restores the server default.",
      );
    // Changing one TTL makes ClickHouse apply every TTL of the table at once.
    const alter = "ALTER TABLE " + name + " ";
    const ttls: {
      // Before and after the changes to columns.
      from: string;
      to: string;
      had: boolean;
      wants: Clause | undefined;
      column?: string;
      uses: ReadonlySet<string>;
    }[] = [];
    const compare = (
      change: Omit<(typeof ttls)[number], "had" | "uses">,
      had: { ast: unknown; clause: Clause | undefined },
      ast: unknown,
      owner?: string,
    ) => {
      if (
        comparable(had.ast, renamed) !== comparable(ast) ||
        // An unchanged TTL must never run again, because it deletes data.
        (had.clause &&
          change.wants &&
          had.clause.numbers !== change.wants.numbers)
      )
        ttls.push({
          ...change,
          had: !!had.clause,
          uses: new Set(
            formerUses
              .filter((use) =>
                owner
                  ? use.clause === "TTL" && use.owner === owner
                  : use.clause === tableTTL,
              )
              .flatMap((use) => [...use.columns]),
          ),
        });
    };
    const formerNames = new Map([...renamed].map(([from, to]) => [to, from]));
    // Neither of these rewrites or deletes anything.
    for (const column of declarations(definition)) {
      const c = String(column.name);
      const from = formerNames.get(c) ?? c;
      const was = declarations(ast).find((old) => old.name === from);
      if (!was) continue;
      const [codec, comment] = [written.codecs.get(c), commentOf(column)];
      const recodes =
        former.codecs.get(from) !== codec ||
        comparable(was.codec) !== comparable(column.codec);
      const recomments = commentOf(was) !== comment;
      if (!recodes && !recomments) continue;
      if (!identifier.test(c))
        return yield* fault(name + "." + c, "Unsupported column identifier.");
      if (recodes) {
        warnings.push(
          name + "." + c + ": the codec covers only new and merged rows.",
        );
        edits.push(
          alter + "MODIFY COLUMN " + c + " " + (codec ?? "REMOVE CODEC") + ";",
        );
      }
      if (recomments)
        edits.push(
          // ClickHouse refuses REMOVE COMMENT on a sign or is_deleted column.
          alter + "COMMENT COLUMN " + c + " " + (comment ?? "''") + ";",
        );
    }
    const comment = commentOf(definition);
    if (commentOf(ast) !== comment)
      edits.push(alter + "MODIFY COMMENT " + (comment ?? "''") + ";");
    for (const column of declarations(definition)) {
      const c = String(column.name);
      const from = formerNames.get(c) ?? c;
      const was = declarations(ast).find((old) => old.name === from);
      if (!was) continue;
      const count = ttls.length;
      compare(
        {
          from: "MODIFY COLUMN " + from + " ",
          to: "MODIFY COLUMN " + c + " ",
          wants: written.ttls.get(c),
          column: c,
        },
        { ast: was.ttl, clause: former.ttls.get(from) },
        column.ttl,
        from,
      );
      if (ttls.length === count) continue;
      if (!identifier.test(c) || !identifier.test(from))
        return yield* fault(name + "." + c, "Unsupported column identifier.");
      if (column.ttl)
        risks.push(
          name +
            "." +
            c +
            ": values that have expired will be replaced with the column's default.",
        );
      else warnings.push(name + "." + c + ": its values no longer expire.");
    }
    const count = ttls.length;
    compare(
      { from: "", to: "MODIFY ", wants: written.ttl },
      { ast: storageOf(ast).ttl_table, clause: former.ttl },
      storageOf(definition).ttl_table,
    );
    if (ttls.length > count)
      if (written.ttl)
        risks.push(name + ": rows that have expired will be deleted.");
      else warnings.push(name + ": its rows no longer expire.");
    // So an old TTL must go before another one changes, or it could still
    // delete what the new one keeps. It must also go before a change to a
    // column that it uses.
    const sets = ttls.filter((ttl) => ttl.wants);
    // Each statement expires values, and the next one would already see them.
    // Together they could then expire more than the new definition does.
    const resets = sets.flatMap(({ column }) => column ?? []);
    if (sets.length > 1)
      for (const c of resets) {
        const reader = uses.find(
          ({ clause, owner, columns }) =>
            owner !== c &&
            (clause === tableTTL ||
              clause === "TTL" ||
              resets.includes(owner ?? "")) &&
            [...columns].some((used) => names(used, c)),
        );
        if (reader)
          return yield* fault(
            name + "." + c,
            "Cannot change several TTLs at once, because " +
              (reader.owner
                ? "the " + reader.clause + " of " + reader.owner
                : reader.clause) +
              " uses this column. One TTL could expire values that make another one delete too much. Change one TTL in each migration and review what expires.",
          );
      }
    const altered = previous.columns
      .filter(([c, type]) => !renamed.has(c) && newCols.get(c) !== type)
      .map(([c]) => c);
    // Some settings decide what an old TTL deletes.
    const configured = set.length + reset.length > 0;
    for (const ttl of ttls)
      if (
        ttl.had &&
        (!ttl.wants ||
          sets.length > 1 ||
          configured ||
          // ClickHouse cannot rename a column if a TTL uses a field of it.
          [...ttl.uses].some((used) =>
            [...renamed.keys()].some((c) => used !== c && names(used, c)),
          ) ||
          altered.some((c) => [...ttl.uses].some((used) => names(used, c))))
      )
        early.unshift(alter + ttl.from + "REMOVE TTL;");
    if (set.length)
      edits.push(
        alter +
          "MODIFY SETTING " +
          set.map(([, { sql }]) => sql).join(", ") +
          ";",
      );
    if (reset.length)
      edits.push(alter + "RESET SETTING " + reset.join(", ") + ";");
    edits.push(...newProjections);
    for (const ttl of sets)
      edits.push(alter + ttl.to + "TTL " + ttl.wants!.sql + ";");
    edits.splice(firstEdit, 0, ...early);
  }
  // A dictionary goes last, so that a view can first be changed in place to do
  // without it. If the table that it reads changes too, it goes before that.
  const late: string[] = [];
  const gone = new Set<string>();
  const edited = (table: string | undefined) =>
    after.some((t) => t.name === table) && !before.some((t) => t.name === table)
      ? true
      : starts.some(
          (s, i) =>
            s.name === table && s.at < (starts[i + 1]?.at ?? edits.length),
        );
  for (const { name, sql } of retiredDictionaries) {
    const source = yield* dictionarySource(sql);
    const statement = "DROP DICTIONARY " + name + ";";
    if (edited(source)) {
      starts.push({ name, at: edits.length });
      edits.push(statement);
      gone.add(name);
    } else late.push(statement);
  }
  // The same for a changed one, unless something needs what it adds.
  const changed = new Map<string, Changed>();
  for (const { name, sql } of replacedDictionaries) {
    const change = yield* changedDictionary(name, before, after, formerly);
    const statement = sql.replace(/^CREATE/, "CREATE OR REPLACE");
    let early = edited(change.later);
    for (const t of after)
      early ||= change.gains(yield* usedDictionaries(t.sql));
    if (early) {
      starts.push({ name, at: edits.length });
      edits.push(statement);
      changed.set(name, change);
    } else late.push(statement);
  }
  const ordinary = yield* ordinaryChanges(
    before,
    after,
    touched,
    options.declaredViews ?? new Set(),
    options.invokerViews ?? new Set(),
    options.recreatedViews ?? new Set(),
    options.restatedViews ?? new Set(),
    (uses) =>
      [...uses.keys()].some(
        (d) => gone.has(d) || !!changed.get(d)?.loses(uses),
      ),
  );
  warnings.push(...ordinary.warnings);
  for (const t of yield* creationOrder(after, ordered)) {
    const previous = before.find((o) => o.name === t.name);
    if (t.engine === "View") continue;
    if (t.engine === "StoredView" && !previous)
      return yield* fault(t.name, needsTarget);
    if (
      objectOf(t.engine) === "materialized view" &&
      (previous?.sql !== t.sql || recreated.has(t.name))
    ) {
      if (requeried.has(t.name)) continue;
      const table = replaced.get(t.name);
      // A table that this migration creates has no rows to lose.
      if (
        table &&
        (before.some((o) => o.name === table) || destinations.has(table))
      )
        risks.push(
          `${t.name}: each refresh deletes all rows in ${table} and replaces them with the result of its query.`,
        );
      const security = yield* materializedNote(
        t.name,
        previous && (yield* materializedRuns(previous.sql)),
        t.sql,
      );
      if (security) warnings.push(t.name + ": " + security.text);
      const sql = yield* emptyView(t.sql);
      if (sql !== t.sql)
        warnings.push(
          t.name +
            ": the view first runs at its next scheduled time. Remove EMPTY to also run it at once.",
        );
      views.push(sql);
    } else if (!previous && !destinations.has(t.name)) {
      starts.push({ name: t.name, at: edits.length });
      edits.push(t.sql);
    }
  }
  if (renames.size || deletions.size || retired.size || unwanted.size)
    return yield* fault(
      "generation",
      "Unused table rename, table drop, view drop or dictionary drop hints.",
    );
  if (hints.size)
    return yield* fault(
      "rename",
      "Unused rename hints: " + [...hints].join(", "),
    );
  const placed = yield* aroundDictionaries(
    before,
    after,
    starts.map(({ name, at }, i) => ({
      name,
      sql: edits.slice(at, starts[i + 1]?.at),
    })),
    formerly,
    changed,
  );
  const first = options.views === "first";
  const sql = [
    ...drops,
    // A view goes before a change that it is in the way of.
    ...ordinary.drops,
    ...(first ? queries : []),
    ...placed.flatMap(({ sql }) => sql),
    ...(first ? [] : queries),
    ...ordinary.views,
    ...views,
    ...late,
  ];
  if (risks.length && !options.destructive && !options.preview)
    return yield* fault(
      "generation",
      risks.join(" ") + " Review with --preview then pass --allow-destructive.",
    );
  if (rewrite && !options.preview && !options.rewrite)
    return yield* fault(
      "generation",
      warnings.join(" ") + " Review then pass --allow-rewrite.",
    );
  return {
    sql,
    risks: [...risks, ...warnings],
    destructive: risks.length > 0,
    rewrite,
  };
});

// A view can change in place, so no insert is missed. That works if its old
// and its new query both suit the tables at that point. A new column has to come
// first, and a column that goes away has to come last. Otherwise replace the view.
export const verifiedPlan = Effect.fn("Schema.verifiedPlan")(function* <
  A,
  E,
  R,
>(
  before: Snapshot,
  after: Snapshot,
  options: Options,
  verify: (
    result: Effect.Success<ReturnType<typeof changes>>,
  ) => Effect.Effect<A, E, R>,
) {
  // Ask about each rename once.
  const answers = new Map<string, string | undefined>();
  const choose = options.chooseRename;
  const asked: Options = {
    ...options,
    ...(choose && {
      chooseRename: (column, candidates) =>
        answers.has(column)
          ? Effect.succeed(answers.get(column))
          : Effect.tap(choose(column, candidates), (answer) =>
              Effect.sync(() => answers.set(column, answer)),
            ),
    }),
  };
  const orders = options.views ? [] : (["last", "first"] as const);
  for (const views of orders) {
    const result = yield* changes(before, after, { ...asked, views });
    const verified = yield* Effect.result(verify(result));
    if (verified._tag === "Success") return verified.success;
    if (!result.sql.some((sql) => /^ALTER TABLE \w+ MODIFY QUERY /.test(sql)))
      return yield* Effect.fail(verified.failure);
  }
  return yield* verify(
    yield* changes(before, after, { ...asked, views: "replace" }),
  );
});
