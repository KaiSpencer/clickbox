import { Database, type DatabaseShape } from "@clickbox/core";
import { editorTokens, waitSettings } from "@clickbox/core/lexer";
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
  // How an earlier migration removed the name. Without it, none did.
  readonly left?: "dropped" | "renamed" | "unrecorded";
};

const unquoted = (name: string) => name.replace(/([`"])(.*?)\1/g, "$2");

const nameIn = Effect.fn("Leftovers.nameIn")(function* (sql: string) {
  // ALTER TABLE t ADD COLUMN IF NOT EXISTS n.x UInt8
  const tokens = yield* editorTokens(sql).pipe(Effect.orDie);
  const options = tokens
    .slice(5, 8)
    .map((t) => t.text.toUpperCase())
    .join(" ");
  let i =
    5 +
    (options === "IF NOT EXISTS" ? 3 : options.startsWith("IF EXISTS") ? 2 : 0);
  let name = tokens[i]?.text ?? "";
  while (tokens[i + 1]?.text === ".") {
    name += "." + (tokens[i + 2]?.text ?? "");
    i += 2;
  }
  return unquoted(name);
});

const removedBy = Effect.fn("Leftovers.removedBy")(function* (
  step: SingleStep,
) {
  if (step.kind === "dropColumn")
    return { kind: "column", name: step.column, left: "dropped" } as const;
  if (step.kind === "renameColumn")
    return { kind: "column", name: step.column, left: "renamed" } as const;
  if (step.kind === "dropIndex")
    return {
      kind: "index",
      name: yield* nameIn(step.sql),
      left: "dropped",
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

/** The names that each statement adds, and how an earlier one removed them. */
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
    const left = parts.findLast((p) => overlap(p, part))?.left;
    added.set(step.path, [
      ...(added.get(step.path) ?? []),
      { ...part, ...(left && { left }) },
    ]);
  }
  return added;
});

const count = Schema.Union([Schema.Number, Schema.NumberFromString]);
const one = <S extends Schema.Top>(row: S) =>
  Schema.decodeUnknownEffect(Schema.Tuple([row]));
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const here = "database=currentDatabase() AND table={table:String}";

const columnFiles = `SELECT
  (SELECT toUInt32(count()) FROM system.parts_columns WHERE ${here} AND active
    AND (column={name:String} OR startsWith(column,concat({name:String},'.')))
    AND column NOT IN (SELECT name FROM system.columns WHERE ${here})) AS files,
  (SELECT toUInt32(count()) FROM system.mutations WHERE ${here} AND NOT is_done AND match(command,{pattern:String})) AS running`;
// ClickHouse does not say which index the files of a part belong to. The parts
// count all of them, and the other table only those of the defined indexes.
// A restart makes both count only the defined ones, so files that an earlier
// stopped cleanup left are then no longer found.
const indexFiles = `SELECT
  toUInt32((SELECT sum(secondary_indices_compressed_bytes) FROM system.parts WHERE ${here} AND active)
    > (SELECT sum(data_compressed_bytes) FROM system.data_skipping_indices WHERE ${here})) AS files,
  (SELECT toUInt32(count()) FROM system.mutations WHERE ${here} AND NOT is_done AND match(command,{pattern:String})) AS running`;

// To rewrite the table also deletes the only copy of the values of a column
// whose rename was stopped, so name every column that has files by mistake.
const rewriteAdvice = Effect.fn("Leftovers.rewriteAdvice")(function* (
  table: string,
  part: Part,
) {
  const db = yield* Database;
  const columns = yield* Effect.result(
    db
      .rows(
        `SELECT DISTINCT column FROM system.parts_columns WHERE ${here} AND active AND column NOT IN (SELECT name FROM system.columns WHERE ${here}) ORDER BY column`,
        { table },
      )
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ column: Schema.String })),
          ),
        ),
      ),
  );
  const others =
    columns._tag === "Success"
      ? columns.success
          .map((c) => c.column)
          .filter((name) => !overlap(part, { kind: "column", name }))
      : [];
  if (others.length)
    return `It also has stored values of ${others.join(", ")}, which it does not define. If a rename of such a column was stopped, they are its only copy, and OPTIMIZE TABLE would delete them. Repair that first, then run OPTIMIZE TABLE ${table} FINAL and try again.`;
  return (
    (columns._tag === "Failure"
      ? "Clickbox cannot check whether a rename in this table was stopped too. If one was, repair it first, because the next statement deletes the values of that column. "
      : "") +
    `Run OPTIMIZE TABLE ${table} FINAL, which rewrites the whole table without them, then try again.`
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
  const { kind, name, left } = part;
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
  if (!found)
    return left
      ? `Cannot check whether ClickHouse has deleted the files of ${object}, because this account does not see the table. Grant SHOW TABLES on ${table}.`
      : undefined;
  const quoted = '[`"]?' + literal(name) + '[`"]?';
  const pattern =
    kind === "index"
      ? `DROP INDEX (IF EXISTS )?${quoted}([ ),]|$)`
      : `(DROP COLUMN (IF EXISTS )?${quoted}([ ),]|$)|RENAME COLUMN (IF EXISTS )?${quoted} TO )`;
  const read = db
    .rows(kind === "index" ? indexFiles : columnFiles, { table, name, pattern })
    .pipe(
      Effect.flatMap(one(Schema.Struct({ files: count, running: count }))),
      Effect.map(([row]) => row),
    );
  let state = yield* Effect.result(read);
  // The two sizes are not read at the same moment, so a merge can come between.
  for (let i = 0; i < 3 && kind === "index"; i++) {
    if (state._tag === "Failure" || !state.success.files) break;
    yield* Effect.sleep("300 millis");
    state = yield* Effect.result(read);
  }
  if (state._tag === "Failure") {
    const error = state.failure;
    const denied = "reason" in error && error.reason === "ACCESS_DENIED";
    // Without rows there are no files. A new target gets here with all history.
    if (found.empty || (denied && !left)) return undefined;
    return (
      `Cannot check whether ClickHouse has deleted the files of ${object}. ` +
      (denied
        ? `Grant SELECT on system.mutations and ${
            kind === "index"
              ? "on system.parts and system.data_skipping_indices"
              : "on system.parts_columns"
          }.`
        : error.message)
    );
  }
  const { files, running } = state.success;
  if (running)
    return `ClickHouse is still deleting the files of ${object}. Until it has finished, ${kind === "index" ? "a new index with this name can hide rows" : "a new column with this name can get the old values"}. Wait until system.mutations has no unfinished mutation for ${table}, then try again. If a mutation fails, latest_fail_reason says why.`;
  if (!files) return undefined;
  if (kind === "index")
    return left
      ? `${table} still has the files of an index that it no longer defines, because their deletion was stopped. A new index can read them and hide rows. ${yield* rewriteAdvice(table, part)} See "A stopped cleanup" in the recovery guide.`
      : undefined;
  return (
    `${table} still has the values of an earlier column ${name}, because their deletion or a rename was stopped. A new column with this name would show them. ` +
    (left === "dropped"
      ? (yield* rewriteAdvice(table, part)) + " See"
      : `If the column was renamed, they are its only copy, so do not run OPTIMIZE TABLE. See`) +
    ` "A stopped cleanup" in the recovery guide.`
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
    left: part.left ?? ("unrecorded" as const),
  }));

/** Why these statements cannot run on what the database holds now. */
export const blockedBy = Effect.fn("Leftovers.blockedBy")(function* (
  statements: readonly string[],
) {
  if (!statements.length) return [];
  const steps = yield* parseChanges([...statements]);
  const added = yield* additions(steps);
  const reasons: string[] = [];
  for (const { path, target } of steps) {
    // The statement before it waits until the files are gone.
    const parts = (added.get(path) ?? []).filter((part) => !part.left);
    const reason = yield* notReady(target, unrecorded(parts));
    if (reason) reasons.push(`${target}: ${reason}`);
  }
  return reasons;
}, Effect.scoped);
