import { Database } from "@clickbox/core";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { granted, tableExists } from "./attempt.ts";
import { innerUuid } from "./catalog.ts";
import { fault } from "./changes.ts";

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

/** The view and the table that DROP VIEW would delete now. */
export const storedDrop = Effect.fn("StoredDrop.read")(function* (
  path: string,
  target: string,
  view: string,
) {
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

/**
 * Proves that somebody dropped the view and its internal table, so that there is
 * nothing left to delete. Anything that is still there can hold the rows.
 */
export const storedGone = Effect.fn("StoredDrop.gone")(function* (
  path: string,
  target: string,
  view: string,
) {
  yield* canSee(path, target, view);
  const db = yield* Database;
  const table = internalTable(view);
  const objects = Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String, id: Schema.String })),
  );
  // A view that was renamed or moved keeps its UUID.
  const live = yield* objects(
    yield* db.rows(
      "SELECT name, toString(uuid) AS id FROM system.tables WHERE uuid={view:UUID} OR (database=currentDatabase() AND name IN ({target:String},{table:String}))",
      { view, target, table },
    ),
  );
  // Read them all: ClickHouse 26.3 fails with a filter on the UUID.
  const detached = yield* db
    .rows(
      "SELECT table AS name, toString(uuid) AS id, (database=currentDatabase()) AS here FROM system.detached_tables",
    )
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({
              name: Schema.String,
              id: Schema.String,
              here: Schema.Number,
            }),
          ),
        ),
      ),
      Effect.mapError((error) =>
        fault(
          path,
          `Cannot check whether ${target} is only detached. Grant SELECT on system.detached_tables. ${error.message}`,
        ),
      ),
    );
  const left = [
    ...live,
    ...detached.filter(
      (row) =>
        row.id === view || (row.here && [target, table].includes(row.name)),
    ),
  ];
  const internal = left.some((row) => row.name === table);
  if (
    left.length ||
    // A row policy can hide them from system.tables, but not from this.
    (yield* tableExists(target)) ||
    (yield* tableExists("`" + table + "`"))
  )
    return yield* fault(
      path,
      internal && left.every((row) => row.name === table)
        ? `${target} is gone, but its internal table still exists and can hold its rows. Clickbox does not delete it or record the drop. See ${docs}.`
        : `Cannot prove that ${target} is gone. It is detached or has another name, or something else has its name. Nothing was recorded. See ${docs}.`,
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
