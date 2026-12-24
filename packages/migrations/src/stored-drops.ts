import { Database } from "@clickbox/core";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { granted } from "./attempt.ts";
import { innerUuid } from "./catalog.ts";
import { fault } from "./changes.ts";
import { isCloud } from "./replicas.ts";

/**
 * What DROP VIEW deletes if a materialized view keeps its own rows. ClickHouse
 * drops its internal table with it, so the approval covers both by UUID.
 */
export type StoredDrop = {
  readonly target: string;
  readonly view: string;
  /** Missing if the view and the table are both gone already. */
  readonly table?: string;
  /** What a reviewer has to know about this server. */
  readonly note: string;
};

export const internalTable = (view: string) => ".inner_id." + view;
const docs =
  "https://clickbox.dev/docs/existing-database#drop-a-view-that-keeps-its-own-rows";

const canSee = Effect.fn("StoredDrop.canSee")(function* (
  path: string,
  target: string,
  view: string,
) {
  const db = yield* Database;
  for (const name of [target, "`" + internalTable(view) + "`"])
    if (!granted(yield* db.rows("CHECK GRANT SHOW TABLES ON " + name)))
      return yield* fault(
        path,
        `Cannot check what dropping ${target} would delete. Grant SHOW TABLES on this database.`,
      );
});

// A Replicated database sends DROP VIEW to every replica, and each one can hold
// other rows. Only Cloud shares them. Do not count the replicas instead: another
// one can join at any time.
const oneCopy = Effect.fn("StoredDrop.oneCopy")(function* (
  path: string,
  target: string,
) {
  const [database] = yield* (yield* Database)
    .rows("SELECT engine FROM system.databases WHERE name=currentDatabase()")
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ engine: Schema.String })),
        ),
      ),
      Effect.orElseSucceed(() => []),
    );
  const byHand =
    "If the database has only one replica, look at the rows, drop the view yourself, then run migrate apply, which records that it is gone. With several replicas, migrate apply refuses to run.";
  if (!database)
    return yield* fault(
      path,
      `Cannot see the engine of this database, so Clickbox does not drop ${target}: with the Replicated engine, other replicas can hold rows that the approval would not show. Grant SELECT on system.databases, without a row policy that hides this one. Or: ${byHand} See ${docs}.`,
    );
  if (database.engine !== "Replicated") return;
  const cloud = yield* isCloud;
  if (!cloud)
    return yield* fault(
      path,
      `Clickbox does not drop ${target} in a database with the Replicated engine. Other replicas can hold rows that the approval would not show, and DROP VIEW deletes those too. ${byHand}${cloud === undefined ? " If this is ClickHouse Cloud, where all replicas share the rows, grant SELECT on system.table_engines instead." : ""} See ${docs}.`,
    );
});

/** The view and the table that DROP VIEW would delete now. */
export const storedDrop = Effect.fn("StoredDrop.read")(function* (
  path: string,
  target: string,
  view: string,
) {
  yield* oneCopy(path, target);
  yield* canSee(path, target, view);
  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        uuid: Schema.String,
        sql: DefinitionText,
        rows: Schema.NullOr(Schema.String),
        size: Schema.NullOr(Schema.String),
      }),
    ),
  )(
    yield* (yield* Database).rows(
      `SELECT name, toString(uuid) AS uuid, ${definitionText("create_table_query")} AS sql, toString(total_rows) AS rows, if(total_bytes < 1024, concat(toString(total_bytes), ' bytes'), concat(toString(total_bytes), ' bytes, ', formatReadableSize(total_bytes))) AS size FROM system.tables WHERE database=currentDatabase() AND name IN ({target:String},{table:String}) SETTINGS show_table_uuid_in_table_create_query_if_not_nil = 1`,
      { target, table: internalTable(view) },
    ),
  );
  const found = rows.find((row) => row.name === target);
  const table = rows.find((row) => row.name === internalTable(view));
  if (
    found?.uuid !== view ||
    !table ||
    // Something can have swapped the table, and DROP VIEW goes by its name.
    innerUuid(found.sql) !== table.uuid
  )
    return yield* fault(
      path,
      `${target} or its internal table is not the one that your migrations recorded, so Clickbox does not drop it. Review schema diff and ${docs}.`,
    );
  return {
    target,
    view,
    table: table.uuid,
    note: `Dropping ${target} also deletes its internal table with ${
      table.rows === null
        ? "an unknown number of rows"
        : `${table.rows} ${table.rows === "1" ? "row" : "rows"} (${table.size ?? "unknown size"})`
    }.`,
  } satisfies StoredDrop;
});

// A row policy or a setting can hide rows of a system table without an error. The
// plan of a query shows every filter that the server adds to it.
const seesAll = Effect.fn("StoredDrop.seesAll")(function* (
  path: string,
  target: string,
  table: "tables" | "detached_tables",
) {
  const plan = yield* (yield* Database)
    .rows(`EXPLAIN PLAN SELECT uuid FROM system.${table}`)
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ explain: Schema.String })),
        ),
      ),
      Effect.map((rows) => rows.map((row) => row.explain).join("\n")),
      Effect.mapError((error) =>
        fault(
          path,
          `Cannot check whether ${target} is gone. Grant SELECT on system.${table}. ${error.message}`,
        ),
      ),
    );
  if (!plan.includes("ReadFromSystem") || /filter/i.test(plan))
    return yield* fault(
      path,
      `Cannot prove that ${target} is gone, because this account may not see every row of system.${table}. Use an account without a row policy on it. Nothing was recorded.`,
    );
});

/**
 * Proves that somebody dropped the view and its internal table, so that there is
 * nothing left to delete. Anything that is still there can hold the rows. Call it
 * last before the drop is recorded. Somebody can still recover the table later.
 */
export const storedGone = Effect.fn("StoredDrop.gone")(function* (
  path: string,
  target: string,
  view: string,
) {
  yield* canSee(path, target, view);
  const db = yield* Database;
  // Another name than the recorded one is hidden without this.
  if (!granted(yield* db.rows("CHECK GRANT SHOW TABLES ON *")))
    return yield* fault(
      path,
      `Cannot check whether ${target} is gone. Grant SHOW TABLES on this database.`,
    );
  yield* seesAll(path, target, "tables");
  yield* seesAll(path, target, "detached_tables");
  const table = internalTable(view);
  const objects = Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String, id: Schema.String })),
  );
  // A view that was renamed or moved keeps its UUID, and the name of its table
  // has that UUID in every database.
  const live = yield* objects(
    yield* db.rows(
      "SELECT name, toString(uuid) AS id FROM system.tables WHERE uuid={view:UUID} OR name={table:String} OR (database=currentDatabase() AND name={target:String})",
      { view, target, table },
    ),
  );
  // Read them all: ClickHouse 26.3 fails with a filter on the UUID.
  const detached = yield* db
    .rows(
      "SELECT table AS name, toString(uuid) AS id FROM system.detached_tables",
    )
    .pipe(Effect.flatMap(objects));
  const left = [
    ...live,
    ...detached.filter((row) => row.id === view || row.name === table),
  ];
  if (left.length)
    return yield* fault(
      path,
      left.every((row) => row.name === table)
        ? `${target} is gone, but its internal table still exists and can hold its rows. Clickbox does not delete it or record the drop. See ${docs}.`
        : `Cannot prove that ${target} is gone. It is detached or has another name, or something else has its name. See ${docs}.`,
    );
  return {
    target,
    view,
    note: `${target} and its internal table are already gone on this server, so Clickbox records the statement without running it.`,
  } satisfies StoredDrop;
});

/** Look again right before the statement. */
export const sameStored = Effect.fn("StoredDrop.same")(function* (
  path: string,
  approved: StoredDrop,
) {
  const { target, view } = approved;
  if (!approved.table) return yield* storedGone(path, target, view);
  const now = yield* storedDrop(path, target, view);
  if (now.table !== approved.table)
    return yield* fault(
      path,
      `The internal table of ${target} was replaced after approval. Review migrate plan again.`,
    );
  return now;
});
