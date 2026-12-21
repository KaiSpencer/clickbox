import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DatabaseShape } from "@clickbox/core";
import { fault } from "./changes.ts";
import { portable } from "./portable.ts";

const table = Schema.Struct({
  name: Schema.String,
  engine: Schema.String,
  sql: Schema.String,
  columns: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});
export const tables = Schema.Array(table);
export type Snapshot = typeof tables.Type;
const rowsSchema = Schema.Array(
  Schema.Struct({
    ...table.fields,
    database: Schema.String,
    uuid: Schema.optional(Schema.String),
  }),
);
export const readSchema = Effect.fn("Schema.read")(function* (
  db: Pick<DatabaseShape, "rows">,
  names?: ReadonlySet<string>,
  filter = true,
  identities?: Map<string, string>,
) {
  const rows = yield* Schema.decodeUnknownEffect(rowsSchema)(
    yield* db.rows(
      `SELECT database, name, engine, create_table_query AS sql, cols AS columns, toString(uuid) AS uuid
    FROM system.tables
    ANY LEFT JOIN (
      SELECT table AS name, groupArray((column_name, column_type)) AS cols
      FROM (
        SELECT table, name AS column_name, type AS column_type
        FROM system.columns
        WHERE database = currentDatabase()
        ORDER BY table, position
      )
      GROUP BY table
    ) AS details USING name
    WHERE database = currentDatabase()
      AND is_temporary = 0
      ${names && filter ? "AND has(JSONExtract({managed:String}, 'Array(String)'), name)" : ""}
      AND name != '_clickbox_migrations'
      AND NOT (database = 'clickbox' AND name IN ('migrations','backfills'))
    ORDER BY name`,
      names && filter ? { managed: JSON.stringify([...names]) } : {},
    ),
  );
  const result: Snapshot[number][] = [];
  for (const row of rows) {
    if (names && !names.has(row.name)) continue;
    if (!row.sql)
      return yield* fault(
        row.name,
        "Missing definition. Verify metadata privileges.",
      );
    const { sql, engine } = yield* portable(row.sql, row.database, row.engine);
    if (row.uuid && engine !== "MaterializedView")
      identities?.set(row.name, row.uuid);
    result.push({
      name: row.name,
      engine,
      sql: sql.replace(
        /, auto_statistics_types = '', default_compression_codec = 'LZ4';$/,
        ";",
      ),
      columns: row.columns,
    });
  }
  return result;
});
export function differences(expected: Snapshot, actual: Snapshot) {
  const names = new Set([...expected, ...actual].map((t) => t.name));
  return [...names].flatMap((name) => {
    const before = expected.find((t) => t.name === name),
      after = actual.find((t) => t.name === name);
    return before?.sql === after?.sql
      ? []
      : [
          {
            name,
            change: !before ? "added" : !after ? "missing" : "changed",
            before: before?.sql,
            after: after?.sql,
          },
        ];
  });
}
export function replayReason(e: { reason?: string; cause: unknown }) {
  return (
    (e.reason ?? "check SQL and dependencies") +
    (e.cause instanceof Error
      ? (e.cause.message
          .match(
            /(?:Unknown (?:expression )?identifier|Missing columns:|Unknown column)[: ]+[`'"]?([\w.]+)/i,
          )?.[1]
          ?.replace(/^/, " ") ?? "")
      : "")
  );
}
