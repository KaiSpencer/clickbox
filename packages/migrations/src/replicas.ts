import { Database, DatabaseError } from "@clickbox/core";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";
import { JournalName } from "./journal.ts";

// A Replicated database copies table definitions to every replica, but not the
// rows of a table without a Replicated engine. Clickbox deploys no Replicated
// engines yet, so its tables and its journal would hold other rows on each.
const guide =
  "See https://clickbox.dev/docs/migration-reference#replicated-databases";
const alternative =
  "Use a database with the Atomic engine on one server instead.";

const databases = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ name: Schema.String, target: Schema.Literals([0, 1]) }),
  ),
);
const engines = Schema.is(
  Schema.Tuple([
    Schema.Struct({
      shared: Schema.Number,
      local: Schema.Number,
      version: Schema.String,
    }),
  ]),
);
const counted = Schema.is(Schema.Tuple([Schema.Struct({ n: Schema.Number })]));

// Cloud replaces every MergeTree engine with a Shared one, so its rows reach
// all replicas. Undefined means that the server did not say what it is.
const isCloud = Effect.gen(function* () {
  const db = yield* Database;
  const rows = yield* db.rows(
    "SELECT toUInt32(countIf(name LIKE 'Shared%MergeTree')) AS shared, toUInt32(countIf(name='MergeTree')) AS local, version() AS version FROM system.table_engines",
  );
  if (!engines(rows)) return undefined;
  const [{ shared, local, version }] = rows;
  if (shared || /cloud/i.test(version)) return true;
  return local ? false : undefined;
}).pipe(Effect.orElseSucceed(() => undefined));

// Either table can be hidden from the account, and system.clusters is empty
// until the server has reached Keeper. Undefined means that neither answered.
const countReplicas = Effect.fn("Replicas.count")(function* (name: string) {
  const db = yield* Database;
  const counts = yield* Effect.forEach(
    [
      // A configured cluster can have the same name, but no such replicas.
      "SELECT toUInt32(count()) AS n FROM system.clusters WHERE cluster={name:String} AND database_replica_name!=''",
      "SELECT toUInt32(max(total_replicas)) AS n FROM system.database_replicas WHERE database={name:String}",
    ],
    (sql) =>
      db.rows(sql, { name }).pipe(
        Effect.map((rows) => (counted(rows) ? rows[0].n : 0)),
        Effect.orElseSucceed(() => 0),
      ),
  );
  return Math.max(...counts) || undefined;
});

const inspect = Effect.fn("Replicas.inspect")(function* (project: boolean) {
  const db = yield* Database;
  const journal = yield* JournalName;
  // Without a project ID, the journal is in the target database.
  const home = project ? journal.split(".")[0]! : "";
  const found = yield* databases(
    yield* db.rows(
      "SELECT name, toUInt8(name=currentDatabase()) AS target FROM system.databases WHERE engine='Replicated' AND name IN (currentDatabase(),{home:String})",
      { home },
    ),
  );
  const target = found.find((row) => row.target);
  const database = target ?? found[0];
  if (!database) return undefined;
  const cloud = yield* isCloud;
  if (cloud) return undefined;
  const { name } = database;
  const replicas = yield* countReplicas(name);
  if (!target) {
    if (replicas === 1) return undefined;
    // Someone may have created the journal with a Replicated engine.
    const replicated = yield* db
      .rows(
        "SELECT 1 FROM system.tables WHERE database={db:String} AND name={table:String} AND engine LIKE 'Replicated%'",
        { db: name, table: journal.split(".")[1]! },
      )
      .pipe(Effect.orElseSucceed(() => []));
    return replicated.length
      ? undefined
      : {
          name,
          refuse: false,
          message: `The database of ${journal} uses the Replicated engine, which does not copy the rows of this journal to other replicas. Always connect to the same server, or keep the journal in a database with the Atomic engine.`,
        };
  }
  const split =
    "The Replicated engine of this database does not copy the rows of plain tables to other replicas, and Clickbox does not support Replicated table engines yet.";
  if (replicas === 1)
    return {
      name,
      refuse: false,
      message: `${split} It has one replica, so nothing is split. Do not add another one.`,
    };
  const uncertain =
    cloud === undefined
      ? " Clickbox could not tell whether this is ClickHouse Cloud, where this is safe."
      : "";
  return replicas === undefined
    ? {
        name,
        refuse: cloud === false,
        message: `${split} Clickbox could not count its replicas. Grant SELECT on system.clusters or system.database_replicas and check that the server can reach Keeper.${uncertain}`,
      }
    : {
        name,
        refuse: cloud === false,
        message: `${split} It has ${replicas} replicas, so each can hold different rows and a different migration history. Inspect every replica before you rely on either.${uncertain}`,
      };
});

const warn = (name: string, message: string) =>
  Console.error("Clickbox: " + name + ": " + message + " " + guide);

// Call this before the first write of a command that creates tables, inserts
// rows or adds to the history.
export const checkReplicas = Effect.fn("Replicas.check")(function* (
  project: boolean,
) {
  const found = yield* inspect(project).pipe(
    Effect.mapError((error) =>
      error instanceof DatabaseError && error.reason === "ACCESS_DENIED"
        ? fault(
            "system.databases",
            "Cannot check whether the target database is replicated. Nothing was changed. Grant SELECT on system.databases.",
          )
        : error,
    ),
  );
  if (!found) return;
  if (found.refuse)
    return yield* fault(
      found.name,
      found.message + " Nothing was changed. " + alternative + " " + guide,
    );
  yield* warn(found.name, found.message);
});

// For commands that do not need the check to be safe.
export const adviseReplicas = Effect.fn("Replicas.advise")(function* (
  project: boolean,
) {
  const found = yield* inspect(project);
  if (found)
    yield* warn(
      found.name,
      found.message +
        (found.refuse
          ? " Commands that change this database are refused. " + alternative
          : ""),
    );
});
