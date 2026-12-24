import { Database } from "@clickbox/core";
import {
  bytesOf,
  definitionText,
  DefinitionText,
  parseExact,
} from "@clickbox/core/exact";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { terminal } from "./attempt.ts";
import { singleSteps } from "./model.ts";
import type { MigrationSteps } from "./source.ts";
import { creates } from "./objects.ts";

// MATERIALIZE and CLEAR PROJECTION change no definition, so nothing but the
// mutation shows whether one has finished. Clickbox waits for one server only, so the
// mutation on that server is the proof. For replicated tables, see cluster.ts.
type Step = MigrationSteps[number];

const alter = Schema.is(
  Schema.Struct({
    command_list: Schema.Struct({
      children: Schema.Tuple([
        Schema.Struct({
          command_type: Schema.Literals([
            "MATERIALIZE_PROJECTION",
            "DROP_PROJECTION",
          ]),
          clear_projection: Schema.Boolean,
          projection: Schema.Struct({ name: Schema.String }),
          // Clickbox never sends this, and it leaves the other partitions out.
          partition: Schema.optional(Schema.Undefined),
        }),
      ]),
    }),
  }),
);
// What a statement does, and to which projection. Parsed, because each server
// version writes names and IF EXISTS in its own way.
export const readParts = Effect.fn("ProjectionParts.read")(function* (
  sql: string,
) {
  const ast = yield* Effect.option(parseExact(sql));
  if (ast._tag === "None" || !alter(ast.value)) return undefined;
  const [command] = ast.value.command_list.children;
  const clears = command.clear_projection;
  return clears || command.command_type === "MATERIALIZE_PROJECTION"
    ? { clears, name: command.projection.name }
    : undefined;
});

const count = Schema.Union([Schema.Number, Schema.NumberFromString]);
const one = <S extends Schema.Top>(row: S) =>
  Schema.decodeUnknownEffect(Schema.Tuple([row]));
const here = "database=currentDatabase() AND table={table:String}";
const number = "toUInt64OrZero(extract(mutation_id,'(\\\\d+)'))";

/**
 * What goes into the attempt before the statement is sent: the number of the
 * last mutation of the table, because only a later one can come from the
 * statement.
 */
export const mutationsBefore = Effect.fn("ProjectionParts.before")(function* (
  step: Step,
) {
  const db = yield* Database;
  const name = (yield* readParts(step.sql))?.name ?? "";
  const found = yield* db
    .rows(
      `SELECT
        (SELECT toUInt32(count()) FROM system.projections WHERE ${here} AND hex(name)={name:String}) AS present,
        (SELECT toString(max(${number})) FROM system.mutations WHERE ${here}) AS last`,
      {
        table: step.target,
        name: bytesOf(name).toString("hex").toUpperCase(),
      },
    )
    .pipe(
      Effect.flatMap(
        one(Schema.Struct({ present: count, last: Schema.String })),
      ),
      Effect.result,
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
        refused: `Table ${step.target} has no projection ${name} on this server, although the migrations add it. Check clickbox schema diff.`,
      };
});

const mutations = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      n: Schema.String,
      id: Schema.String,
      command: DefinitionText,
      done: count,
      killed: count,
      left: count,
      reason: Schema.String,
    }),
  ),
);
export type PartsState =
  | { readonly is: "done" | "unknown" | "stopped" }
  | { readonly is: "running"; readonly left?: number }
  // ClickHouse tries again until somebody kills the mutation.
  | {
      readonly is: "failed";
      readonly id: string;
      readonly reason: string;
      // Whether it is an earlier mutation, which holds this one up.
      readonly other: boolean;
    };

/** What became of a statement that was sent with this attempt. */
export const partsState = Effect.fn("ProjectionParts.state")(function* (
  step: Step,
  attempt: string,
  // Whether ClickHouse answered with an exception.
  refused = false,
) {
  const db = yield* Database;
  const last = attempt
    .split(":")
    .find((part) => /^m\d+$/.test(part))
    ?.slice(1);
  const wanted = yield* readParts(step.sql);
  const state = (state: PartsState) => state;
  if (last === undefined || !wanted) return state({ is: "unknown" });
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
      `SELECT toString(${number}) AS n, mutation_id AS id, ${definitionText("command")} AS command, is_done AS done, is_killed AS killed, toString(parts_to_do) AS left, latest_fail_reason AS reason
      FROM system.mutations WHERE ${here} AND (NOT is_done OR ${number}>{last:UInt64}) ORDER BY ${number}`,
      { table: step.target, last },
    ),
  );
  const own: (typeof rows)[number][] = [];
  for (const row of rows) {
    if (BigInt(row.n) <= BigInt(last)) continue;
    const command = yield* readParts(
      "ALTER TABLE t " + row.command.replace(/^\(([^]*)\)$/, "$1"),
    );
    if (command?.name === wanted.name && command.clears === wanted.clears)
      own.push(row);
  }
  // On ClickHouse Cloud, a killed mutation stays in the list.
  if (own.some((row) => row.done && !row.killed)) return state({ is: "done" });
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
            other: !own.includes(failing),
          }
        : { is: "running", left: open.left },
    );
  }
  if (active) return state({ is: "running" });
  // A killed mutation in the list can come from somebody else, while this request
  // is still on its way. Only an exception of the attempt itself rules that out.
  return state({
    is: refused || logged === "failed" ? "stopped" : "unknown",
  });
});

export const keepsFailing = (
  step: Step,
  { id, reason, other }: Extract<PartsState, { is: "failed" }>,
) =>
  (other
    ? `This statement waits for an earlier mutation of ${step.target}, which does not belong to it and which fails.`
    : "ClickHouse keeps trying this statement, and it fails.") +
  ` Mutation ${id}: ${reason.trim().slice(0, 500)}\nSee https://clickbox.dev/docs/recovery#projections-of-stored-rows for what to do.`;

/**
 * Watch a statement that ended without a good answer. The server continues
 * without the client.
 */
export const awaitParts = Effect.fn("ProjectionParts.await")(function* (
  step: Step,
  attempt: string,
  refused: boolean,
  interval = 5000,
) {
  let last: PartsState = { is: "unknown" };
  let said = false;
  for (let idle = 0; idle < 4;) {
    const found = yield* Effect.result(partsState(step, attempt, refused));
    if (found._tag === "Success") last = found.success;
    // Three more tries, because the log is written with a delay.
    idle =
      found._tag === "Success" && found.success.is === "running" ? 0 : idle + 1;
    if (found._tag === "Success" && !/^(running|unknown)$/.test(last.is))
      return last;
    if (idle === 4) break;
    if (!said)
      yield* Console.error(
        `Clickbox: The answer ended before ${step.kind === "clearProjection" ? "CLEAR" : "MATERIALIZE"} PROJECTION on ${step.target} had finished. Waiting for the server to finish it.`,
      );
    said = true;
    yield* Effect.sleep(interval);
  }
  return last;
});

const size = Schema.Struct({ stored: count, bytes: Schema.String });
/**
 * What the table of each pending MATERIALIZE PROJECTION holds before this run.
 * Only for a table that keeps its name, and only if nothing in the run can fill
 * tables, because that says little about what the statement will read.
 */
export const readsStored = Effect.fn("ProjectionParts.reads")(function* (
  pending: MigrationSteps,
) {
  const db = yield* Database;
  const notes = new Map<string, string>();
  const steps = singleSteps(pending);
  // Rows reach other tables through views, and a migration can wait for a backfill.
  if (
    pending.some((step) => step.requires) ||
    steps.some(
      (s) =>
        creates(s, "materialized view") ||
        /^(insert|modifyQuery|modifyRefresh)$/.test(s.kind),
    )
  )
    return notes;
  const moved = new Set(
    steps.flatMap((step) =>
      step.kind === "renameTable" || step.kind === "exchangeTables"
        ? [step.target, step.to]
        : /^(create|dropTable)$/.test(step.kind)
          ? [step.target]
          : [],
    ),
  );
  for (const { kind, path, target } of steps) {
    if (kind !== "materializeProjection" || moved.has(target)) continue;
    const found = yield* db
      .rows(
        `SELECT toString(sum(rows)) AS stored, formatReadableSize(sum(data_compressed_bytes)) AS bytes FROM system.parts WHERE ${here} AND active`,
        { table: target },
      )
      .pipe(Effect.flatMap(one(size)), Effect.option);
    if (found._tag === "None") continue;
    const [{ stored, bytes }] = found.value;
    notes.set(
      path,
      `Before this run, ${target} has ${stored.toLocaleString("en-US")} rows, ${bytes} compressed.`,
    );
  }
  return notes;
});
