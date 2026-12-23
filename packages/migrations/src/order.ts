import { parseSql } from "@clickbox/core/parser";
import * as Effect from "effect/Effect";
import { queryReads } from "./facts.ts";

type Definition = {
  readonly name: string;
  readonly sql: string;
  // Whether this is a materialized view, which also needs the table it writes to.
  readonly writes: boolean;
};

/** How creationOrder reads an object that has its engine. */
export const ordered = (object: {
  readonly name: string;
  readonly engine: string;
  readonly sql: string;
}): Definition => ({
  name: object.name,
  sql: object.sql,
  writes: object.engine === "MaterializedView",
});

/**
 * The order in which to create objects of one database. Tables come before
 * materialized views, and otherwise the given order stays. An object moves only
 * if one that comes later reads it.
 */
export const creationOrder = Effect.fn("Schema.creationOrder")(function* <T>(
  objects: readonly T[],
  define: (object: T) => Definition,
) {
  const all = objects.map((object) => ({ object, ...define(object) }));
  const rest = [
    ...all.filter((o) => !o.writes),
    ...all.filter((o) => o.writes),
  ];
  const placed = new Set<(typeof all)[number]>();
  const visit = (
    current: (typeof all)[number],
    above: readonly (typeof all)[number][],
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (placed.has(current)) return;
      const path = [...above, current];
      // Most definitions name nothing that is still missing, so few are parsed.
      const missing = rest.filter(
        (o) =>
          !placed.has(o) && !path.includes(o) && current.sql.includes(o.name),
      );
      if (missing.length) {
        // Replay reports a definition that does not parse.
        const ast = yield* parseSql(current.sql).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const { tables, members } = queryReads(ast);
        for (const o of missing)
          if (tables.has(o.name) || members.has(o.name)) yield* visit(o, path);
      }
      placed.add(current);
    });
  for (const o of rest) yield* visit(o, []);
  return [...placed].map((o) => o.object);
});
