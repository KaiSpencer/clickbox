import { AnalysisEngine } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const field = Schema.Struct({
  table: Schema.String,
  name: Schema.String,
  type: Schema.String,
  is_in_sorting_key: Schema.Number,
});
export type Column = typeof field.Type;
export type Catalog = Map<string, Map<string, Column>>;
// Each replay has a new engine. A failed read never poisons the next attempt.
const cache = new WeakMap<object, Catalog>();
export const catalog = Effect.gen(function* () {
  const db = yield* AnalysisEngine;
  const cached = cache.get(db);
  if (cached) return cached;
  const rows = yield* db.rows(
    "SELECT table, name, type, is_in_sorting_key FROM system.columns WHERE database = currentDatabase() ORDER BY table, position",
    {},
  );
  const tables: Catalog = new Map();
  for (const column of yield* Schema.decodeUnknownEffect(Schema.Array(field))(
    rows,
  )) {
    const fields = tables.get(column.table) ?? new Map<string, Column>();
    fields.set(column.name, column);
    tables.set(column.table, fields);
  }
  cache.set(db, tables);
  return tables;
});
