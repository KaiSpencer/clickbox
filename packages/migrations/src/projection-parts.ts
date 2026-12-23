import { Database } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { terminal } from "./attempt.ts";
import { effective } from "./catalog.ts";
import { nameIn } from "./leftovers.ts";
import { idleKey, type Reviewed } from "./model.ts";
import type { MigrationSteps } from "./source.ts";

// MATERIALIZE PROJECTION and CLEAR PROJECTION change no definition, so nothing
// but the mutation shows whether one of them has finished.
type Step = MigrationSteps[number];

const alter = Schema.is(
  Schema.Struct({
    settings_ast: Schema.optional(
      Schema.Struct({
        changes: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            value: Schema.Struct({ value: Schema.Unknown }),
          }),
        ),
      }),
    ),
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          command_type: Schema.String,
          clear_projection: Schema.Boolean,
          projection: Schema.Struct({ name: Schema.String }),
          partition: Schema.optional(Schema.Unknown),
        }),
      ]),
    }),
  }),
);
// Parsed, because each server version writes names and IF EXISTS in its own way.
const read = Effect.fn("ProjectionParts.read")(function* (sql: string) {
  const ast = yield* parseSql(sql).pipe(Effect.option);
  if (ast._tag === "None" || !alter(ast.value)) return undefined;
  const [command] = ast.value.command_list.children;
  const { name } = command.projection;
  // Clickbox never sends this, and it leaves the other partitions as they were.
  if (command.partition) return undefined;
  const clears = command.clear_projection;
  if (!clears && command.command_type !== "MATERIALIZE_PROJECTION")
    return undefined;
  const waits = clears ? "alter_sync" : "mutations_sync";
  return {
    clears,
    name,
    // Whether it waits for all replicas.
    everywhere: !!ast.value.settings_ast?.changes.some(
      (change) => change.name === waits && String(change.value.value) === "2",
    ),
  };
});

const title = (step: Step, name: string) =>
  `${step.kind === "clearProjection" ? "CLEAR" : "MATERIALIZE"} PROJECTION ${name} of ${step.target}`;

const count = Schema.Union([Schema.Number, Schema.NumberFromString]);
const one = <S extends Schema.Top>(row: S) =>
  Schema.decodeUnknownEffect(Schema.Tuple([row]));
const here = "database=currentDatabase() AND table={table:String}";
const number = "toUInt64OrZero(extract(mutation_id,'(\\\\d+)'))";

/**
 * What goes into the attempt before the statement is sent: the number of the
 * last mutation of the table. Only a later one can come from the statement.
 */
export const mutationsBefore = Effect.fn("ProjectionParts.before")(function* (
  step: Step,
) {
  const db = yield* Database;
  const wanted = yield* read(step.sql);
  const found = yield* Effect.result(
    db
      .rows(
        `SELECT
        (SELECT toUInt32(count()) FROM system.projections WHERE ${here} AND name={name:String}) AS present,
        (SELECT toString(max(${number})) FROM system.mutations WHERE ${here}) AS last`,
        { table: step.target, name: wanted?.name ?? "" },
      )
      .pipe(
        Effect.flatMap(
          one(Schema.Struct({ present: count, last: Schema.String })),
        ),
      ),
  );
  if (found._tag === "Failure")
    return {
      refused: `Clickbox reads system.projections and system.mutations to follow this statement, and could not. Grant SELECT on both. ${found.failure.message}`,
    };
  const [{ present, last }] = found.success;
  // ClickHouse accepts such a name, and then does nothing.
  return present
    ? { mark: "m" + last }
    : {
        refused: `Table ${step.target} has no projection ${wanted?.name} on this server, although the migrations add it. Check clickbox schema diff.`,
      };
});
const markOf = (attempt: string) =>
  attempt
    .split(":")
    .find((part) => /^m\d+$/.test(part))
    ?.slice(1);

const mutations = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      n: Schema.String,
      id: Schema.String,
      command: Schema.String,
      done: count,
      killed: count,
      left: count,
      reason: Schema.String,
      database: Schema.String,
      replicated: count,
    }),
  ),
);
export type PartsState =
  | { readonly is: "done" | "unknown" | "stopped" }
  // Done on this server, but the statement also waits for other replicas.
  | { readonly is: "elsewhere" }
  | { readonly is: "running"; readonly left?: number }
  // ClickHouse tries again until somebody kills the mutation.
  | {
      readonly is: "failed";
      readonly id: string;
      readonly reason: string;
      readonly database: string;
      readonly command: string;
      // Whether it is an earlier mutation, which holds this one up.
      readonly other: boolean;
    };

/** What became of a statement that was sent with this attempt. */
export const partsState = Effect.fn("ProjectionParts.state")(function* (
  step: Step,
  attempt: string,
  // What ClickHouse answered, if it did.
  answer?: "finished" | "failed",
) {
  const db = yield* Database;
  const mark = markOf(attempt);
  const wanted = yield* read(step.sql);
  const state = (state: PartsState) => state;
  if (mark === undefined || !wanted) return state({ is: "unknown" });
  // The log goes first. Whatever it says has ended, the mutations below then
  // show in full.
  const logged = yield* terminal(attempt, step.sql);
  // The server waits for the mutation, so only a finished one ends without an
  // exception.
  if (logged === "finished") return state({ is: "done" });
  const active = yield* db
    .rows("SELECT 1 FROM system.processes WHERE query_id={attempt:String}", {
      attempt,
    })
    .pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );
  const rows = yield* mutations(
    yield* db.rows(
      `SELECT toString(${number}) AS n, mutation_id AS id, command, is_done AS done, is_killed AS killed, toString(parts_to_do) AS left, latest_fail_reason AS reason, database,
        (SELECT toUInt8(countIf(startsWith(engine,'Replicated'))) FROM system.tables WHERE database=currentDatabase() AND name={table:String}) AS replicated
      FROM system.mutations WHERE ${here} AND (NOT is_done OR ${number}>{mark:UInt64}) ORDER BY ${number}`,
      { table: step.target, mark },
    ),
  );
  const own: (typeof rows)[number][] = [];
  for (const row of rows) {
    if (BigInt(row.n) <= BigInt(mark)) continue;
    const command = yield* read(
      "ALTER TABLE t " + row.command.replace(/^\(([^]*)\)$/, "$1"),
    );
    if (command?.name === wanted.name && command.clears === wanted.clears)
      own.push(row);
  }
  // On ClickHouse Cloud, a killed mutation stays in the list.
  const done = own.find((row) => row.done && !row.killed);
  const elsewhere = !!done?.replicated && wanted.everywhere;
  if (done && (!elsewhere || answer === "finished"))
    return state({ is: "done" });
  const open = own.findLast((row) => !row.done && !row.killed);
  if (open) {
    // They run in order, so an earlier one that fails holds this one up.
    const failing = rows.find(
      (row) =>
        !row.done &&
        !row.killed &&
        row.reason &&
        BigInt(row.n) <= BigInt(open.n),
    );
    return state(
      failing
        ? {
            is: "failed",
            id: failing.id,
            reason: failing.reason,
            database: failing.database,
            command: failing.command,
            other: !own.includes(failing),
          }
        : { is: "running", left: open.left },
    );
  }
  if (active) return state({ is: "running" });
  if (elsewhere && answer !== "failed" && logged !== "failed")
    return state({ is: "elsewhere" });
  if (answer === "failed" || logged === "failed" || own.length)
    return state({ is: "stopped" });
  return state({ is: answer === "finished" ? "done" : "unknown" });
});

const quote = (text: string) => "'" + text.replace(/[\\']/g, "\\$&") + "'";
export const keepsFailing = (
  step: Step,
  state: Extract<PartsState, { is: "failed" }>,
) =>
  state.other
    ? // Killed, an UPDATE or DELETE would stay half done.
      `This statement waits for an earlier mutation of ${step.target}, ${state.id}, which fails: ${state.reason.trim().slice(0, 500)}\nThat one does not belong to this statement. See its command in system.mutations, and correct the cause. Then run clickbox migrate resolve.`
    : `ClickHouse keeps trying this statement, and it fails: ${state.reason.trim().slice(0, 500)}\nCorrect the cause and wait, or run KILL MUTATION WHERE database = ${quote(state.database)} AND table = ${quote(step.target)} AND mutation_id = ${quote(state.id)} AND command = ${quote(state.command)}. Then run clickbox migrate resolve.`;

/**
 * Watch a statement whose answer did not say that it has finished. The server
 * continues without the client.
 */
export const awaitParts = Effect.fn("ProjectionParts.await")(function* (
  step: Step,
  attempt: string,
  answer: "finished" | "failed" | undefined,
  interval = 5000,
) {
  const name = (yield* read(step.sql))?.name ?? "";
  let last: PartsState = { is: "unknown" };
  let said = false;
  for (let idle = 0; idle < 4;) {
    const found = yield* Effect.result(partsState(step, attempt, answer));
    if (found._tag === "Success") last = found.success;
    // Three more tries, because the log is written with a delay.
    idle =
      found._tag === "Success" && found.success.is === "running" ? 0 : idle + 1;
    if (
      found._tag === "Success" &&
      !/^(running|unknown|elsewhere)$/.test(last.is)
    )
      return last;
    if (idle === 4) break;
    if (!said)
      yield* Console.error(
        `Clickbox: The answer ended before ${title(step, name)} had finished. Waiting for the server to finish it.`,
      );
    said = true;
    yield* Effect.sleep(interval);
  }
  return last;
});

const needs = (column: string) =>
  `arrayExists(c -> c=${column} OR startsWith(c,concat(${column},'.')),JSONExtract({columns:String},'Array(String)'))`;
const cost = Schema.Struct({
  parts: count,
  stored: count,
  missing: count,
  compact: count,
  size: Schema.String,
  total: Schema.String,
});
/** How much each pending MATERIALIZE PROJECTION reads on this server. */
export const readsStored = Effect.fn("ProjectionParts.reads")(function* (
  steps: MigrationSteps,
  pending: MigrationSteps,
  { absent, idle, builds }: Pick<Reviewed, "absent" | "idle" | "builds">,
) {
  const notes = new Map<string, string>();
  // The names that the tables have on the server now, before this run renames
  // any. Undefined for a table that this run creates, which has no rows yet.
  const current = new Map<string, string | undefined>();
  const now = (name: string) => (current.has(name) ? current.get(name) : name);
  // Parts can have a projection that this run replaces.
  const replaced = new Set<string>();
  // Tables whose columns this run changes, so the server cannot tell what the
  // projection will read.
  const changed = new Set<string>();
  const db = yield* Database;
  const waiting = new Set(pending.map((step) => step.path));
  // All steps, because CREATE TABLE IF NOT EXISTS can name an older table.
  for (const step of effective(steps)) {
    if (!waiting.has(step.path) || absent.has(step.path)) continue;
    const { target, path } = step;
    const table = now(target);
    if (step.kind === "create") current.set(target, undefined);
    if (step.kind === "renameTable") current.set(step.to, table);
    if (step.kind === "exchangeTables")
      current.set(target, now(step.to)).set(step.to, table);
    if (table === undefined) continue;
    if (/^(add|rename|modify)Column$/.test(step.kind)) changed.add(table);
    if (step.kind === "addProjection" || step.kind === "clearProjection") {
      const name = yield* nameIn(step.sql);
      if (!idle.has(idleKey(path, name))) replaced.add(idleKey(table, name));
    }
    const build = builds.get(path);
    if (step.kind !== "materializeProjection" || !build) continue;
    const { name, columns } = build;
    const found = yield* db
      .rows(
        `WITH (SELECT groupArray(name) FROM system.parts WHERE ${here} AND active AND ({all:UInt8} OR NOT has(projections,{name:String}))) AS todo
        SELECT toString(length(todo)) AS parts,
          (SELECT toString(sum(rows)) FROM system.parts WHERE ${here} AND active AND has(todo,name)) AS stored,
          (SELECT toString(count()) FROM system.columns WHERE ${here} AND ${needs("name")} AND name NOT IN (
            SELECT column FROM system.parts_columns WHERE ${here} AND active AND has(todo,name) GROUP BY column HAVING uniqExact(name)=length(todo))) AS missing,
          (SELECT toString(sumIf(data_compressed_bytes,part_type!='Wide')) FROM system.parts WHERE ${here} AND active AND has(todo,name)) AS compact,
          formatReadableSize(sumIf(column_data_compressed_bytes,part_type='Wide' AND ${needs("column")})+toUInt64(compact)) AS size,
          formatReadableSize(sumIf(column_data_compressed_bytes,part_type='Wide')+toUInt64(compact)) AS total
        FROM system.parts_columns WHERE ${here} AND active AND has(todo,name)`,
        {
          table,
          name,
          all: replaced.has(idleKey(table, name)) ? "1" : "0",
          columns: JSON.stringify(columns ?? []),
        },
      )
      .pipe(Effect.flatMap(one(cost)), Effect.option);
    if (found._tag === "None") {
      notes.set(
        path,
        `Could not read the size of ${table}. Grant SELECT on system.columns, system.parts and system.parts_columns to see how much this reads.`,
      );
      continue;
    }
    const [{ parts, stored, missing, compact, size, total }] = found.value;
    // A column that some part does not store can be computed from any other.
    const unknown = !!columns && (changed.has(table) || missing > 0);
    // Compact parts do not tell the size of a column, so they count in full.
    const limit = unknown || (!!columns && compact > 0);
    notes.set(
      path,
      parts
        ? `On this server it reads about ${stored.toLocaleString("en-US")} rows, ${limit ? "up to " : ""}${columns && !unknown ? size : total} compressed.`
        : "On this server there is nothing to build yet.",
    );
  }
  return notes;
});
