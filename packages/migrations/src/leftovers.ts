import { Database, type DatabaseShape } from "@clickbox/core";
import { editorTokens, waitSettings } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { serverException } from "./attempt.ts";
import { parseChanges } from "./generate.ts";
import { effective } from "./catalog.ts";
import { exchange, singleSteps, type SingleStep } from "./model.ts";
import type { MigrationSteps } from "./source.ts";

// ClickHouse drops a column or an index at once, but deletes its files from
// each part later. An index with the same name would then read those files and
// miss rows. If the cleanup is stopped, a column with the same name shows the
// old values.
type Part = {
  readonly kind: "column" | "index";
  readonly name: string;
  // Whether an earlier statement may have removed the name. Someone can also
  // have done that by hand, so this matters only if the check is impossible.
  readonly known?: boolean;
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
        ]),
      ]),
    }),
  }),
);
// As ClickHouse reads it, because a quoted name can contain escapes.
const nameIn = Effect.fn("Leftovers.nameIn")(function* (sql: string) {
  const { command_list } = yield* alter(yield* parseSql(sql));
  const [command] = command_list.children;
  return "col_decl" in command
    ? command.col_decl.name
    : "index_decl" in command
      ? command.index_decl.name
      : command.index.name;
}, Effect.orDie);

const removedBy = Effect.fn("Leftovers.removedBy")(function* (
  step: SingleStep,
) {
  if (step.kind === "dropColumn")
    return { kind: "column", name: step.column, known: true } as const;
  if (step.kind === "renameColumn")
    return { kind: "column", name: step.column, known: true } as const;
  if (step.kind === "dropIndex")
    return {
      kind: "index",
      name: yield* nameIn(step.sql),
      known: true,
    } as const;
  return undefined;
});
const addedBy = Effect.fn("Leftovers.addedBy")(function* (step: SingleStep) {
  if (step.kind !== "addColumn" && step.kind !== "addIndex") return undefined;
  const kind = step.kind === "addColumn" ? "column" : "index";
  return { kind, name: yield* nameIn(step.sql) } as const;
});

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
    if (removed) gone.set(step.target, [...parts, removed]);
    const part = yield* addedBy(step);
    if (!part) continue;
    const known = parts.some((p) => overlap(p, part));
    added.set(step.path, [...(added.get(step.path) ?? []), { ...part, known }]);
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
    AND (column={name:String} OR startsWith(column,concat({name:String},'.')))) AS files,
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

const columnState = Effect.fn("Leftovers.columnState")(function* (
  table: string,
  name: string,
  pattern: string,
) {
  const db = yield* Database;
  const [row] = yield* one(
    Schema.Struct({
      files: count,
      visible: count,
      total: count,
      running: count,
    }),
  )(yield* db.rows(columnFiles, { table, name, pattern }));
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
// history cannot either, because someone can have renamed it by hand.
const rewriteAdvice = Effect.fn("Leftovers.rewriteAdvice")(function* (
  table: string,
) {
  const db = yield* Database;
  const found = yield* Effect.result(
    db
      .rows(
        `SELECT (SELECT arraySort(groupUniqArray(column)) ${undefinedColumns}) AS columns, ${visibleParts}, ${activeParts}`,
        { table },
      )
      .pipe(
        Effect.flatMap(
          one(
            Schema.Struct({
              columns: Schema.Array(Schema.String),
              visible: count,
              total: count,
            }),
          ),
        ),
        Effect.map(([row]) => row),
      ),
  );
  const columns = found._tag === "Success" ? found.success.columns : [];
  const complete =
    found._tag === "Success" && found.success.visible === found.success.total;
  const optimize = `OPTIMIZE TABLE ${table} FINAL, which rewrites the whole table without the old files, then try again. See "A stopped cleanup" in the recovery guide.`;
  if (complete && !columns.length) return `Run ${optimize}`;
  return (
    (columns.length
      ? `The table has stored values of ${columns.join(", ")}, which it does not define. If a rename of such a column was stopped, they are its only copy`
      : "Clickbox cannot check whether a rename in this table was stopped too. If one was, the files have the only copy of its values") +
    `, and OPTIMIZE TABLE would delete them, so repair the rename first. Otherwise, run ${optimize}`
  );
});

/**
 * Why the files of a removed column or index are a problem, or undefined if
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
      `Clickbox: Could not check whether ${table} has files of an earlier ${kind} ${name}. If someone dropped or renamed one by hand and stopped the cleanup, ${kind === "index" ? "the new index can hide rows" : "the new column shows its values"}. ${reason}`,
    );
    return undefined;
  });
  if (!found)
    return yield* unchecked(
      `This account does not see the table. Grant SHOW TABLES on ${table}.`,
    );
  const quoted = '[`"]?' + literal(name) + '[`"]?';
  const pattern = `(DROP COLUMN (IF EXISTS )?${quoted}([ ),]|$)|RENAME COLUMN (IF EXISTS )?${quoted} TO )`;
  const state = yield* Effect.result(
    consistent(
      kind === "index" ? indexState(table) : columnState(table, name, pattern),
    ),
  );
  if (state._tag === "Failure") {
    const error = state.failure;
    const denied = "reason" in error && error.reason === "ACCESS_DENIED";
    // Without rows there are no files. A new target gets here with all history.
    if (found.empty) return undefined;
    if (denied)
      return yield* unchecked(
        `Grant SELECT on system.mutations and ${
          kind === "index"
            ? "on system.parts and system.data_skipping_indices"
            : "on system.parts_columns"
        }.`,
      );
    return `Cannot check whether ClickHouse has deleted the files of ${object}. ${error.message}`;
  }
  if (!state.success)
    return `Cannot check whether ${table} has files of an earlier ${kind}. Either its parts changed during every check, or this account does not see all of them. Try again while there are fewer inserts. If that does not help, check for a row policy on ${kind === "index" ? "system.parts or system.data_skipping_indices" : "system.parts_columns"}.`;
  const { files, running } = state.success;
  if (running)
    return `ClickHouse is still deleting the files of ${kind === "index" ? `a dropped index of ${table}` : object}. Until it has finished, ${kind === "index" ? "a new index can hide rows" : "a new column with this name can get the old values"}. Wait until system.mutations has no unfinished mutation for ${table}, then try again. If a mutation fails, latest_fail_reason says why.`;
  if (!files) return undefined;
  return (
    (kind === "index"
      ? `${table} still has the files of an index that it no longer defines, because their deletion was stopped or has not finished. A new index can read them and hide rows. `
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

/** Why the files of what this statement removed are not gone yet. */
export const notCleaned = Effect.fn("Leftovers.notCleaned")(function* (
  step: MigrationSteps[number],
) {
  for (const single of singleSteps([step])) {
    const part = yield* removedBy(single);
    const reason = part && (yield* leftover(step.target, part));
    if (reason) return reason;
  }
  return undefined;
});

/**
 * The connection to send this statement with. With alter_sync = 0 the server
 * answers before it has deleted the files, so ask it to wait. Any other value
 * already waits, and one in the statement wins.
 */
export const waiting = Effect.fn("Leftovers.waiting")(function* (
  step: MigrationSteps[number],
) {
  const db = yield* Database;
  const ready = (db: DatabaseShape) => ({ db, refused: undefined });
  const refused = (reason: string) => ({ db: undefined, refused: reason });
  if (
    !singleSteps([step]).some((s) =>
      /^(dropColumn|renameColumn|dropIndex)$/.test(s.kind),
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
  if (value !== "0") return ready(db);
  const waits = db.withSettings?.({ alter_sync: "1" });
  const why =
    "This account has alter_sync = 0, so ClickHouse would answer before it has deleted the old files. ";
  if (!waits) return refused(why + "This connection cannot change it.");
  const allowed = yield* Effect.result(waits.rows("SELECT 1"));
  if (allowed._tag === "Success") return ready(waits);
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
) {
  if (!statements.length) return [];
  const steps = yield* separately(statements);
  const added = yield* additions(steps);
  const reasons: string[] = [];
  for (const { path, target } of steps) {
    // The statement before it waits until the files are gone.
    const parts = (added.get(path) ?? []).filter((part) => !part.known);
    const reason = yield* notReady(target, unrecorded(parts));
    if (reason) reasons.push(`${target}: ${reason}`);
  }
  return reasons;
});
