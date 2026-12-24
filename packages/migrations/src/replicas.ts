import { Database, DatabaseError } from "@clickbox/core";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fault } from "./changes.ts";
import { backfillTable, JournalName } from "./journal.ts";
import { refuseReplicatedSteps } from "./replicated.ts";
import { externalSteps } from "./source.ts";

// A Replicated database copies table definitions to every replica, but not the
// rows of a table without a Replicated engine. Clickbox deploys no Replicated
// engines yet (see replicated.ts), so its tables and its journal would hold other rows on each.
const guide =
  "See https://clickbox.dev/docs/migration-reference#replicated-databases";
const alternative =
  "Use a database with the Atomic engine on one server instead.";

const unchecked = <A, E, R>(advice: Effect.Effect<A, E, R>) =>
  advice.pipe(
    Effect.timeout("3 seconds"),
    Effect.catch(() =>
      Console.error(
        "Clickbox: Could not check whether the database is replicated, so its rows and history may differ between replicas. Check SELECT on system.databases. " +
          guide,
      ),
    ),
  );

const databases = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      engine: Schema.String,
      target: Schema.Literals([0, 1]),
    }),
  ),
);
const exists = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ result: Schema.Literals([0, 1]) })]),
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

// Undefined means that the number is not certain. The rows of system.clusters
// can prove that there are several replicas, but a row policy can hide some, so
// only the total that the database reports proves that there is one.
const countReplicas = Effect.fn("Replicas.count")(function* (name: string) {
  const db = yield* Database;
  const count = (sql: string) =>
    db.rows(sql, { name }).pipe(
      Effect.map((rows) => (counted(rows) ? rows[0].n : 0)),
      Effect.orElseSucceed(() => 0),
    );
  const total = yield* count(
    "SELECT toUInt32(max(total_replicas)) AS n FROM system.database_replicas WHERE database={name:String}",
  );
  // A configured cluster can have the same name, but no such replicas.
  const listed = yield* count(
    "SELECT toUInt32(count()) AS n FROM system.clusters WHERE cluster={name:String} AND database_replica_name!=''",
  );
  const most = Math.max(total, listed);
  return most > 1 || total === 1 ? most : undefined;
});

// Treat what the account may not read like what a row policy hides, so that the
// server is still identified first. Other failures end the command.
const visible = <R>(
  rows: Effect.Effect<unknown[], DatabaseError, R>,
): Effect.Effect<unknown[], DatabaseError, R> =>
  rows.pipe(
    Effect.catch((error) =>
      error.reason === "ACCESS_DENIED"
        ? Effect.succeed([])
        : Effect.fail(error),
    ),
  );

const tables = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);
type Scope = { readonly project: boolean; readonly jobs?: boolean };
const inspect = Effect.fn("Replicas.inspect")(function* ({
  project,
  jobs,
}: Scope) {
  const db = yield* Database;
  const journal = yield* JournalName;
  // Without a project ID, the journal is in the target database.
  const home = project ? journal.split(".")[0]! : "";
  const list = () =>
    visible(
      db.rows(
        "SELECT name, engine, toUInt8(name=currentDatabase()) AS target FROM system.databases WHERE name IN (currentDatabase(),{home:String})",
        { home },
      ),
    ).pipe(Effect.flatMap(databases));
  let listed = yield* list();
  // A row policy can hide a database without an error. The one for the default
  // journal may also not exist yet, or another run may have just created it.
  const missing = () => !!home && !listed.some((row) => row.name === home);
  const seesTarget = () => listed.some((row) => row.target);
  const present =
    seesTarget() &&
    missing() &&
    (yield* exists(yield* db.rows("EXISTS DATABASE " + home)))[0].result;
  if (present) listed = yield* list();
  const hidden = !seesTarget()
    ? "the target database"
    : present && missing()
      ? home
      : undefined;
  const found = listed.filter((row) => row.engine === "Replicated");
  if (!found.length && !hidden) return undefined;
  const cloud = yield* isCloud;
  if (cloud) return undefined;
  const uncertain =
    cloud === undefined
      ? " Clickbox could not tell whether this is ClickHouse Cloud, where this is safe."
      : "";
  const results = [];
  if (hidden)
    results.push({
      name: "system.databases",
      rank: 1,
      refuse: cloud === false,
      message: `Clickbox cannot see the engine of ${hidden}, so it cannot tell whether rows and history would differ between replicas. Check the grants and row policies on system.databases.${uncertain}`,
    });
  for (const { name, target } of found) {
    let reason =
      "The Replicated engine of this database does not copy the rows of plain tables to other replicas, and Clickbox cannot create replicated tables yet.";
    if (!target) {
      // Someone may have created these tables with a Replicated engine.
      const names = [journal, ...(jobs ? [backfillTable(journal)] : [])];
      const replicated = new Set(
        (yield* tables(
          yield* visible(
            db.rows(
              "SELECT concat(database,'.',name) AS name FROM system.tables WHERE database={db:String} AND engine LIKE 'Replicated%'",
              { db: name },
            ),
          ),
        )).map((row) => row.name),
      );
      const plain = names.filter((table) => !replicated.has(table));
      // The engine alone does not prove that all replicas share these rows. They
      // can be in several shards, or lag behind.
      if (!plain.length) {
        results.push({
          name,
          rank: 1,
          refuse: false,
          message: `This database holds the Clickbox history in ${names.join(" and ")}. Clickbox does not check yet that its replicas agree, so always connect to the same server.${uncertain}`,
        });
        continue;
      }
      reason = `This database holds the Clickbox history in ${plain.join(" and ")}. Its Replicated engine does not copy those rows to other replicas.`;
    }
    const replicas = yield* countReplicas(name);
    results.push({
      name,
      rank: replicas === undefined ? 1 : replicas > 1 ? 2 : 0,
      // Without a count, one more grant is a smaller cost than split rows.
      refuse: cloud === false && replicas !== 1,
      message:
        reason +
        (replicas === 1
          ? " It has one replica now, so new rows are not split. Do not add another one."
          : replicas === undefined
            ? " Clickbox could not count its replicas. Grant SELECT on system.database_replicas and check that the server can reach Keeper." +
              uncertain
            : ` It has ${replicas} replicas, so each can hold different rows and a different migration history. Inspect every replica before you rely on either.` +
              uncertain),
    });
  }
  // A warning never hides a refusal. Then report several replicas before an
  // unknown number. They all lead to the same guide.
  return results.sort(
    (a, b) => Number(b.refuse) - Number(a.refuse) || b.rank - a.rank,
  )[0];
});

const warn = (name: string, message: string) =>
  Console.error("Clickbox: " + name + ": " + message + " " + guide);

// Call this before the first write of a command that creates tables, inserts
// rows or adds to the history. Set jobs if it writes to the backfill journal.
export const checkReplicas = Effect.fn("Replicas.check")(function* (
  scope: Scope,
) {
  const found = yield* inspect(scope);
  if (!found) return;
  if (found.refuse)
    return yield* fault(
      found.name,
      found.message + " Nothing was changed. " + alternative + " " + guide,
    );
  yield* warn(found.name, found.message);
});

// For commands that do not need the check to be safe. Say so if it fails, but
// do not fail the command.
export const adviseReplicas = Effect.fn("Replicas.advise")(function* (
  scope: Scope,
) {
  const found = yield* inspect(scope);
  if (found)
    yield* warn(
      found.name,
      found.message +
        (found.refuse
          ? " Commands that change this database are refused. " + alternative
          : ""),
    );
}, unchecked);

/**
 * For everything that starts to write. A job that runs can still be paused, and
 * an earlier attempt resolved. Rows that reach an external table through another
 * replica would not run a view on this one.
 */
export const refuseExternal = (root: string) =>
  Effect.flatMap(externalSteps(root), refuseReplicatedSteps);
