import { Database, type DatabaseShape } from "@clickbox/core";
import { editorTokens, waitSettings } from "@clickbox/core/lexer";
import { bytesOf, parseExact } from "@clickbox/core/exact";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { serverException } from "./attempt.ts";
import { parseChanges } from "./generate.ts";
import { effective } from "./catalog.ts";
import {
  exchange,
  idleKey,
  quotedName,
  type Reviewed,
  singleSteps,
  type SingleStep,
  waits,
} from "./model.ts";
import type { MigrationSteps } from "./source.ts";

// ClickHouse drops a column or an index at once, but deletes its files from
// each part later. An index with the same name would then read those files and
// miss rows, and so would a projection. If the cleanup is stopped, a column with
// the same name shows the old values.
type Part = {
  readonly kind: "column" | "index" | "projection";
  readonly name: string;
  // Whether an earlier statement may have removed the name. Someone can also
  // have done that by hand, so this matters only if the check is impossible.
  readonly known?: boolean;
  // The last statement that removed it.
  readonly by?: string;
};

const unquoted = (name: string) => name.replace(/([`"])(.*?)\1/g, "$2");

const named = Schema.Struct({ name: Schema.String });
const alter = Schema.decodeUnknownEffect(
  Schema.Struct({
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Union([
          Schema.Struct({ col_decl: named }),
          Schema.Struct({ index_decl: named }),
          Schema.Struct({ index: named }),
          // This one can also name the projection after AFTER.
          Schema.Struct({ projection_decl: named }),
          Schema.Struct({ projection: named }),
        ]),
      ]),
    }),
  }),
);
// As ClickHouse reads it, because a quoted name can contain escapes.
const nameIn = Effect.fn("Leftovers.nameIn")(function* (sql: string) {
  const { command_list } = yield* alter(yield* parseExact(sql));
  const [command] = command_list.children;
  return "col_decl" in command
    ? command.col_decl.name
    : "index_decl" in command
      ? command.index_decl.name
      : "index" in command
        ? command.index.name
        : "projection_decl" in command
          ? command.projection_decl.name
          : command.projection.name;
}, Effect.orDie);

const removedBy = Effect.fn("Leftovers.removedBy")(function* (
  step: SingleStep,
) {
  if (step.kind === "dropColumn")
    return { kind: "column", name: step.column, known: true } as const;
  if (step.kind === "renameColumn")
    return { kind: "column", name: step.column, known: true } as const;
  if (step.kind === "dropIndex" || step.kind === "dropProjection")
    return {
      kind: step.kind === "dropIndex" ? "index" : "projection",
      name: yield* nameIn(step.sql),
      known: true,
    } as const;
  return undefined;
});
const addedBy = Effect.fn("Leftovers.addedBy")(function* (step: SingleStep) {
  const kind = (
    {
      addColumn: "column",
      addIndex: "index",
      addProjection: "projection",
    } as const
  )[step.kind as string];
  return kind && { kind, name: yield* nameIn(step.sql) };
});

// A column or an index can have the name of such a projection.
const changesNothing = (idle: Reviewed["idle"], path: string, part: Part) =>
  part.kind === "projection" && idle.has(idleKey(path, part.name));

const overlap = (a: Part, b: Part) =>
  a.kind === b.kind &&
  (a.name === b.name ||
    (a.kind === "column" &&
      (a.name.startsWith(b.name + ".") || b.name.startsWith(a.name + "."))));

/** The names that each statement adds, and whether an earlier one removed them. */
export const additions = Effect.fn("Leftovers.additions")(function* (
  steps: MigrationSteps,
  // Statements that are never sent, because there is nothing to drop.
  absent: ReadonlySet<string> = new Set(),
  idle: Reviewed["idle"] = new Set(),
) {
  const gone = new Map<string, Part[]>();
  const added = new Map<string, Part[]>();
  for (const step of effective(steps)) {
    if (absent.has(step.path)) continue;
    if (step.kind === "create" || step.kind === "dropTable")
      gone.delete(step.target);
    if (step.kind === "renameTable") {
      gone.set(step.to, gone.get(step.target) ?? []);
      gone.delete(step.target);
    }
    if (step.kind === "exchangeTables") exchange(gone, step.target, step.to);
    const parts = gone.get(step.target) ?? [];
    const removed = yield* removedBy(step);
    if (removed && !changesNothing(idle, step.path, removed))
      gone.set(step.target, [...parts, { ...removed, by: step.path }]);
    const part = yield* addedBy(step);
    if (!part || changesNothing(idle, step.path, part)) continue;
    const before = parts.findLast((p) => overlap(p, part));
    added.set(step.path, [
      ...(added.get(step.path) ?? []),
      { ...part, known: !!before, ...(before?.by && { by: before.by }) },
    ]);
  }
  return added;
});

const count = Schema.Union([Schema.Number, Schema.NumberFromString]);
const one = <S extends Schema.Top>(row: S) =>
  Schema.decodeUnknownEffect(Schema.Tuple([row]));
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const here = "database=currentDatabase() AND table={table:String}";

// A row policy hides rows of a system table without an error. This count comes
// from the table itself, so it shows whether the account sees every part. An
// alias called active would replace the column of that name in a filter.
const activeParts =
  "(SELECT toUInt32(ifNull(any(active_parts),0)) FROM system.tables WHERE database=currentDatabase() AND name={table:String}) AS total";
const visibleParts = `(SELECT toUInt32(uniqExact(name)) FROM system.parts_columns WHERE ${here} AND active) AS visible`;
const undefinedColumns = `FROM system.parts_columns WHERE ${here} AND active AND column NOT IN (SELECT name FROM system.columns WHERE ${here})`;

const columnFiles = `SELECT
  (SELECT toUInt32(count()) ${undefinedColumns}
    AND (column=unhex({hex:String}) OR startsWith(column,concat(unhex({hex:String}),'.')))) AS files,
  ${visibleParts}, ${activeParts},
  (SELECT toUInt32(count()) FROM system.mutations WHERE ${here} AND NOT is_done AND match(command,{pattern:String})) AS running`;
// ClickHouse does not say which index the files of a part belong to. The parts
// count all of them, and the other table only those of the defined indexes.
// A restart makes both count only the defined ones, so files that an earlier
// stopped cleanup did not delete are then no longer found.
// ClickHouse writes a name into a command as SQL, with escapes of its own, so
// wait for every unfinished drop of an index and not only for this name.
const indexSizes = {
  all: `SELECT toString(sum(secondary_indices_compressed_bytes)) AS bytes, toUInt32(count()) AS visible, ${activeParts}, toString(sum(cityHash64(name))) AS parts FROM system.parts WHERE ${here} AND active`,
  defined: `SELECT toString(sum(data_compressed_bytes)) AS bytes FROM system.data_skipping_indices WHERE ${here}`,
  running: `SELECT toUInt32(count()) AS running FROM system.mutations WHERE ${here} AND NOT is_done AND position(command,'DROP INDEX ')>0`,
};
const bytes = Schema.Struct({ bytes: Schema.String });
// After a restart, ClickHouse lists only the defined projections of a part. The
// files of another one stay, and nothing but CHECK TABLE finds them.
const projectionFiles = `SELECT toUInt32(countIf(has(projections,unhex({hex:String})))) AS files, toUInt32(count()) AS visible, ${activeParts},
  (SELECT toUInt32(count()) FROM system.mutations WHERE ${here} AND NOT is_done AND position(command,'DROP PROJECTION ')>0) AS running
  FROM system.parts WHERE ${here} AND active`;

// The counts and sizes are not read at the same moment, so an insert or a merge
// can come between. Undefined if no reading was consistent.
const consistent = Effect.fn("Leftovers.consistent")(function* <A, E, R>(
  read: Effect.Effect<A | undefined, E, R>,
) {
  for (let i = 0; i < 40; i++) {
    if (i) yield* Effect.sleep("100 millis");
    const found = yield* read;
    if (found !== undefined) return found;
  }
  return undefined;
});

const namedState = Effect.fn("Leftovers.namedState")(function* (
  sql: string,
  parameters: Record<string, string>,
) {
  const db = yield* Database;
  const [row] = yield* one(
    Schema.Struct({
      files: count,
      visible: count,
      total: count,
      running: count,
    }),
  )(yield* db.rows(sql, parameters));
  // What it does see is reason enough to stop.
  return row.files || row.running || row.visible === row.total
    ? row
    : undefined;
});

const indexState = Effect.fn("Leftovers.indexState")(function* (table: string) {
  const db = yield* Database;
  const parts = Effect.flatMap(
    db.rows(indexSizes.all, { table }),
    one(
      Schema.Struct({
        ...bytes.fields,
        visible: count,
        total: count,
        parts: Schema.String,
      }),
    ),
  );
  const [{ running }] = yield* one(Schema.Struct({ running: count }))(
    yield* db.rows(indexSizes.running, { table }),
  );
  if (running) return { files: 0, running };
  const [before] = yield* parts;
  const [defined] = yield* one(bytes)(
    yield* db.rows(indexSizes.defined, { table }),
  );
  const [after] = yield* parts;
  const extra = BigInt(before.bytes) - BigInt(defined.bytes);
  return before.visible === before.total &&
    before.visible === after.visible &&
    before.parts === after.parts &&
    before.bytes === after.bytes &&
    // The defined indexes cannot have more than all of them.
    extra >= 0n
    ? { files: extra ? 1 : 0, running }
    : undefined;
});

// To rewrite the table also deletes the only copy of the values of a column
// whose rename was stopped. Nothing on the server tells that from a drop, and
// history cannot either, because someone can have renamed it by hand. So always
// say it, even if this account sees no such column.
const rewriteAdvice = Effect.fn("Leftovers.rewriteAdvice")(function* (
  table: string,
) {
  const db = yield* Database;
  const found = yield* Effect.result(
    db
      .rows(
        `SELECT arraySort(groupUniqArray(column)) AS columns ${undefinedColumns}`,
        { table },
      )
      .pipe(
        Effect.flatMap(
          one(Schema.Struct({ columns: Schema.Array(Schema.String) })),
        ),
        Effect.map(([row]) => row.columns),
      ),
  );
  const columns = found._tag === "Success" ? found.success : [];
  return (
    (columns.length
      ? `The table has stored values of ${columns.join(", ")}, which it does not define. `
      : "") +
    // With optimize_skip_merged_partitions, the server can skip a part without
    // an error, and the old files stay.
    `If a rename of a column in this table was stopped, the files have the only copy of its values, and OPTIMIZE TABLE would delete them, so repair the rename first. Otherwise, run OPTIMIZE TABLE ${table} FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1, which rewrites the whole table without the old files, then try again. See "A stopped cleanup" in the recovery guide.`
  );
});

// What old files do to a new object, and where to look for them.
const about = {
  column: {
    effect: "column shows its values",
    early: "column with this name can get the old values",
    tables: ["system.parts_columns"],
  },
  index: {
    effect: "index can hide rows",
    early: "index can hide rows",
    tables: ["system.parts", "system.data_skipping_indices"],
  },
  projection: {
    effect: "projection can give wrong results",
    early: "projection with this name can give wrong results",
    tables: ["system.parts"],
  },
} as const;

/**
 * Why the files of a removed column, index or projection are a problem, or undefined if
 * there are none.
 */
export const leftover = Effect.fn("Leftovers.leftover")(function* (
  table: string,
  part: Part,
) {
  const db = yield* Database;
  const { kind, name, known } = part;
  const object = `${kind} ${table}.${name}`;
  const [found] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ engine: Schema.String, empty: count })),
  )(
    yield* db.rows(
      "SELECT engine, toUInt32(ifNull(total_rows=0,0)) AS empty FROM system.tables WHERE database=currentDatabase() AND name={table:String}",
      { table },
    ),
  );
  if (found && !found.engine.endsWith("MergeTree")) return undefined;
  // Clickbox stops if the name was used before. Otherwise it only says so,
  // because most new names have no old files.
  const unchecked = Effect.fnUntraced(function* (reason: string) {
    if (known)
      return `Cannot check whether ClickHouse has deleted the files of ${object}. ${reason}`;
    yield* Console.error(
      `Clickbox: Could not check whether ${table} has files of an earlier ${kind} ${name}. If someone dropped or renamed one by hand and stopped the cleanup, the new ${about[kind].effect}. ${reason}`,
    );
    return undefined;
  });
  if (!found)
    return yield* unchecked(
      `This account does not see the table. Grant SHOW TABLES on ${table}.`,
    );
  const quoted = '[`"]?' + literal(name) + '[`"]?';
  const hex = bytesOf(name).toString("hex");
  const pattern = `(DROP COLUMN (IF EXISTS )?${quoted}([ ),]|$)|RENAME COLUMN (IF EXISTS )?${quoted} TO )`;
  const state = yield* Effect.result(
    consistent(
      kind === "index"
        ? indexState(table)
        : kind === "projection"
          ? namedState(projectionFiles, { table, hex })
          : namedState(columnFiles, { table, hex, pattern }),
    ),
  );
  if (state._tag === "Failure") {
    const error = state.failure;
    const denied = "reason" in error && error.reason === "ACCESS_DENIED";
    // Without rows there are no files. A new target gets here with all history.
    if (found.empty) return undefined;
    if (denied)
      return yield* unchecked(
        `Grant SELECT on system.mutations and ${about[kind].tables
          .map((name) => "on " + name)
          .join(" and ")}.`,
      );
    return `Cannot check whether ClickHouse has deleted the files of ${object}. ${error.message}`;
  }
  if (!state.success)
    return `Cannot check whether ${table} has files of an earlier ${kind}. Either its parts changed during every check, or this account does not see all of them. Try again while there are fewer inserts. If that does not help, check for a row policy on ${about[kind].tables.join(" or ")}.`;
  const { files, running } = state.success;
  if (running)
    return `ClickHouse is still deleting the files of ${kind === "index" ? `a dropped index of ${table}` : object}. Until it has finished, a new ${about[kind].early}. Wait until system.mutations has no unfinished mutation for ${table}, then try again. If a mutation fails, latest_fail_reason says why.`;
  if (!files) return undefined;
  return (
    (kind === "index"
      ? `${table} still has the files of an index that it no longer defines, because their deletion was stopped or has not finished. A new index can read them and hide rows. `
      : kind === "projection"
        ? `${table} still has the files of an earlier projection ${name}, because their deletion was stopped. A new projection with this name would read them and give wrong results. `
        : `${table} still has the values of an earlier column ${name}, because their deletion or a rename was stopped. A new column with this name would show them. `) +
    (yield* rewriteAdvice(table))
  );
});

/** Why this statement must not run yet, because of names that it adds. */
export const notReady = Effect.fn("Leftovers.notReady")(function* (
  table: string,
  parts: readonly Part[],
) {
  for (const part of parts) {
    const reason = yield* leftover(table, part);
    if (reason) return reason;
  }
  return undefined;
});

/**
 * The projections whose old files a later statement of the same run deletes, by
 * the statement that adds them and their name. A run can stop before a migration
 * that waits for a backfill and at the copy of a rebuild. The projection is then
 * in use for as long as that takes, so nothing after it counts.
 */
export const clearedLater = Effect.fn("Leftovers.clearedLater")(function* (
  pending: MigrationSteps,
  absent: ReadonlySet<string>,
  idle: Reviewed["idle"],
) {
  const cleared = new Set<string>();
  const steps = singleSteps(pending);
  for (const [i, step] of steps.entries()) {
    if (step.kind !== "addProjection" || absent.has(step.path)) continue;
    const name = yield* nameIn(step.sql);
    let table = step.target;
    let clear = false;
    for (let j = i + 1; j < steps.length; j++) {
      const next = steps[j]!;
      if (waits(steps, j) || (next.kind === "insert" && next.copy)) break;
      // Another table can take the name, and ClickHouse can refuse the drop.
      if (next.kind === "dropTable" && next.target === table) break;
      if (next.kind === "renameTable" || next.kind === "exchangeTables") {
        if (next.target === table) table = next.to;
        else if (next.kind === "exchangeTables" && next.to === table)
          table = next.target;
        continue;
      }
      if (
        next.target === table &&
        (next.kind === "addProjection" || next.kind === "clearProjection") &&
        (yield* nameIn(next.sql)) === name &&
        !idle.has(idleKey(next.path, name))
      )
        clear = next.kind === "clearProjection";
    }
    if (clear) cleared.add(idleKey(step.path, name));
  }
  return cleared;
});

/**
 * What to say about projections whose name was dropped before this run. Files of
 * a stopped cleanup are no longer found after a restart, and an old partition
 * brings its own. The new projection reads them after the next restart.
 */
export const reused = Effect.fn("Leftovers.reused")(function* (
  added: ReadonlyMap<string, readonly Part[]>,
  // The statements to look at, none of which has renamed a table yet.
  steps: MigrationSteps,
  // Whether a statement ran before this run.
  applied: (path: string) => boolean,
  // Names whose old files a later statement of this run deletes.
  cleared: Reviewed["idle"] = new Set(),
) {
  const notes = new Map<string, string>();
  // The name that each table has now.
  const current = new Map<string, string>();
  const now = (name: string) => current.get(name) ?? name;
  const found = steps.flatMap((step) => {
    const { path, target } = step;
    if (step.kind === "renameTable" || step.kind === "exchangeTables") {
      const [from, to] = [now(target), now(step.to)];
      current.set(step.to, from).set(target, to);
    }
    const names = (added.get(path) ?? [])
      .filter((p) => p.kind === "projection" && p.by && applied(p.by))
      .map((p) => p.name);
    return names.length ? [{ path, target, table: now(target), names }] : [];
  });
  if (!found.length) return notes;
  const db = yield* Database;
  // Only tables with one copy. Nothing here shows what other replicas hold.
  const rows = yield* db
    .rows(
      "SELECT name, toUInt8(ifNull(total_rows,1)=0) AS empty FROM system.tables WHERE database=currentDatabase() AND match(engine,'^(Replacing|Summing|Aggregating|Collapsing|VersionedCollapsing)?MergeTree$')",
    )
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({ name: Schema.String, empty: Schema.Number }),
          ),
        ),
      ),
      // A note too many is better than none.
      Effect.orElseSucceed(() => []),
    );
  const single = new Map(rows.map((row) => [row.name, row.empty]));
  for (const { path, target, table, names } of found) {
    if (single.get(table)) continue;
    const left = names.filter(
      (name) => !single.has(table) || !cleared.has(idleKey(path, name)),
    );
    if (!left.length) continue;
    notes.set(
      path,
      left
        .map(
          (name) =>
            `${target} had a projection ${name} before. If its cleanup was ever stopped, or an old partition is attached, the new one can give wrong results after a restart of the server. To rule that out, run ALTER TABLE ${target} CLEAR PROJECTION ${quotedName(name)} after this statement, in the same migration if it is not applied yet. See https://clickbox.dev/docs/recovery#old-files-of-a-projection.`,
        )
        .join(" "),
    );
  }
  return notes;
});

/** Why the files of what this statement removed are not gone yet. */
export const notCleaned = Effect.fn("Leftovers.notCleaned")(function* (
  step: MigrationSteps[number],
  idle: Reviewed["idle"],
) {
  for (const single of singleSteps([step])) {
    const part = yield* removedBy(single);
    const reason =
      part &&
      !changesNothing(idle, step.path, part) &&
      (yield* leftover(step.target, part));
    if (reason) return reason;
  }
  return undefined;
});

/**
 * The connection to send this statement with. With alter_sync = 0 the server
 * answers before it has deleted the files, so ask it to wait. Any other value
 * already waits, and one in the statement wins. CLEAR PROJECTION always waits
 * for one server, because Clickbox follows its mutation there.
 */
export const waiting = Effect.fn("Leftovers.waiting")(function* (
  step: MigrationSteps[number],
) {
  const db = yield* Database;
  const ready = (db: DatabaseShape) => ({ db, refused: undefined });
  const refused = (reason: string) => ({ db: undefined, refused: reason });
  if (
    !singleSteps([step]).some((s) =>
      /^(dropColumn|renameColumn|dropIndex|dropProjection|clearProjection)$/.test(
        s.kind,
      ),
    )
  )
    return ready(db);
  const tokens = yield* editorTokens(step.sql).pipe(Effect.orDie);
  const settings = waitSettings(tokens);
  if (
    settings !== undefined &&
    tokens.slice(settings).some((t) => unquoted(t.text) === "alter_sync")
  )
    return ready(db);
  const [{ value }] = yield* one(Schema.Struct({ value: Schema.String }))(
    yield* db.rows("SELECT toString(getSetting('alter_sync')) AS value"),
  );
  if (value === "1" || (value !== "0" && step.kind !== "clearProjection"))
    return ready(db);
  const patient = db.withSettings?.({ alter_sync: "1" });
  const why =
    `This account has alter_sync = ${value}, so ClickHouse would ` +
    (value === "0"
      ? "answer before it has deleted the old files. "
      : "wait for all replicas, and Clickbox can follow only this one. ");
  if (!patient) return refused(why + "This connection cannot change it.");
  const allowed = yield* Effect.result(patient.rows("SELECT 1"));
  if (allowed._tag === "Success") return ready(patient);
  if (!serverException(allowed.failure)) return yield* allowed.failure;
  return refused(
    why +
      `It also refuses alter_sync = 1 (${allowed.failure.reason}). Allow this account to set it to 1, or set 1 in its settings profile.`,
  );
});

// Such a statement comes from the schema, not from a migration, so nothing says
// whether something had the name before.
export const unrecorded = (parts: readonly Part[] = []) =>
  parts.map((part) => ({
    ...part,
    known: true,
  }));

/** One step for each statement. They need no semicolon, unlike in a file. */
export const separately = (statements: readonly string[]) =>
  Effect.forEach(statements, (sql, i) =>
    Effect.map(Effect.scoped(parseChanges([sql])), ([step]) => ({
      ...step!,
      path: "statement#" + (i + 1),
    })),
  );

/** Why these statements cannot run on what the database holds now. */
export const blockedBy = Effect.fn("Leftovers.blockedBy")(function* (
  statements: readonly string[],
  // Tables that these statements create, so nothing is left in them.
  created: readonly { readonly table: string; readonly column?: string }[] = [],
) {
  if (!statements.length) return [];
  const fresh = new Set(
    created.flatMap(({ table, column }) => (column ? [] : [table])),
  );
  const steps = yield* separately(statements);
  const added = yield* additions(steps);
  const reasons: string[] = [];
  for (const { path, target } of steps) {
    if (fresh.has(target)) continue;
    // The statement before it waits until the files are gone.
    const parts = (added.get(path) ?? []).filter((part) => !part.known);
    const reason = yield* notReady(target, unrecorded(parts));
    if (reason) reasons.push(`${target}: ${reason}`);
  }
  return reasons;
});
