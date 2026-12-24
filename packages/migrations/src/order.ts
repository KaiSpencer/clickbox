import { readDictionary } from "@clickbox/core/dictionary";
import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { dictionaryUses, type DictionaryUses, queryReads } from "./facts.ts";

type Definition = {
  readonly name: string;
  readonly sql: string;
  readonly kind:
    | "table"
    | "dictionary"
    | "stored view"
    | "view"
    | "materialized view";
};

/** How creationOrder reads an object that has its engine. */
export const ordered = (object: {
  readonly name: string;
  readonly engine: string;
  readonly sql: string;
}): Definition => ({
  name: object.name,
  sql: object.sql,
  kind:
    object.engine === "MaterializedView"
      ? "materialized view"
      : object.engine === "View"
        ? "view"
        : object.engine === "StoredView"
          ? "stored view"
          : object.engine === "Dictionary"
            ? "dictionary"
            : "table",
});

/** The attributes that a definition looks up, by dictionary. */
export const usedDictionaries = (sql: string) =>
  parseSql(sql).pipe(
    Effect.map(dictionaryUses),
    // Replay reports a definition that does not parse.
    Effect.orElseSucceed((): DictionaryUses => new Map()),
  );

export const dictionaryOf = (
  sql: string,
  types?: ReadonlyMap<string, string>,
) =>
  editorTokens(sql).pipe(
    Effect.map((tokens) => {
      const read = readDictionary(tokens, false, types);
      return "refused" in read ? undefined : read;
    }),
    Effect.orElseSucceed(() => undefined),
  );
/** The table of the same database that a dictionary reads, if any. */
export const dictionarySource = (sql: string) =>
  Effect.map(dictionaryOf(sql), (read) => read?.table);

/**
 * The order in which to create objects of one database: tables and
 * dictionaries, then materialized views without a TO table, then ordinary views,
 * each after the views that it reads, then the other materialized views.
 *
 * Tables and materialized views never move among themselves, not even for
 * DEPENDS ON. ClickHouse accepts any order there, and saved baselines and
 * approved plans contain the given one. The exception is a table whose defaults
 * use a dictionary, which has to come after it and the table that it reads.
 */
export const creationOrder = Effect.fn("Schema.creationOrder")(function* <T>(
  objects: readonly T[],
  define: (object: T) => Definition,
) {
  const all = objects.map((object) => ({ object, ...define(object) }));
  type Item = (typeof all)[number];
  const of = (kind: Definition["kind"]) => all.filter((o) => o.kind === kind);
  const views = new Map(of("view").map((o) => [o.name, o]));
  const sorted: Item[] = [];
  const seen = new Set<Item>();
  const visit = (view: Item): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Replay reports a cycle.
      if (seen.has(view)) return;
      seen.add(view);
      // Replay also reports a definition that does not parse.
      const ast = yield* parseSql(view.sql).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const { tables, memberTables } = queryReads(ast);
      for (const name of [...tables, ...memberTables]) {
        const source = views.get(name);
        if (source) yield* visit(source);
      }
      sorted.push(view);
    });
  for (const view of views.values()) yield* visit(view);
  const dictionaries = new Map(of("dictionary").map((o) => [o.name, o]));
  let tables = of("table");
  if (dictionaries.size) {
    const named = new Map(tables.map((o) => [o.name, o]));
    const placed = new Set<Item>();
    const place = (item: Item): Effect.Effect<void> =>
      Effect.gen(function* () {
        // Replay reports a cycle here too.
        if (seen.has(item)) return;
        seen.add(item);
        if (item.kind === "dictionary") {
          const source = named.get((yield* dictionarySource(item.sql)) ?? "");
          if (source) yield* place(source);
        } else
          for (const name of (yield* usedDictionaries(item.sql)).keys()) {
            const used = dictionaries.get(name);
            if (used) yield* place(used);
          }
        placed.add(item);
      });
    for (const item of [...tables, ...dictionaries.values()])
      yield* place(item);
    tables = [...placed];
  }
  return [
    ...tables,
    ...of("stored view"),
    ...sorted,
    ...of("materialized view"),
  ].map((o) => o.object);
});
