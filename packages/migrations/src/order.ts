import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { queryReads } from "./facts.ts";

type Definition = {
  readonly name: string;
  readonly sql: string;
  readonly kind: "table" | "view" | "materialized view";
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
        : "table",
});

/**
 * The order in which to create objects of one database: tables, then ordinary
 * views, each after the views that it reads, then materialized views.
 *
 * Tables and materialized views never move among themselves, not even for
 * DEPENDS ON. ClickHouse accepts any order there, and saved baselines and
 * approved plans contain the given one.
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
  return [...of("table"), ...sorted, ...of("materialized view")].map(
    (o) => o.object,
  );
});
