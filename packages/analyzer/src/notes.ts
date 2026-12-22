import { processResult } from "@clickbox/core/platform";
import * as Effect from "effect/Effect";
import { catalog } from "./catalog.ts";
import {
  performanceNotes,
  performanceQuery,
  probeTables,
  tableKeys,
  type PerformanceNote,
} from "./performance.ts";
import type { createProber } from "./prober.ts";
import { joinProfile } from "./query.ts";

// Notes for queries that passed analysis, by file. This fails if the planning
// process does, so a caller never mistakes that for "no notes". A query that
// ClickHouse cannot plan only loses its own notes.
export const fileNotes = Effect.fn("Performance.files")(function* (
  files: ReadonlyMap<string, string>,
  schema: string,
  prober: ReturnType<typeof createProber>,
) {
  const tables = yield* catalog,
    keys = yield* tableKeys,
    probe = yield* probeTables,
    join = yield* Effect.try(joinProfile);
  const found = new Map<string, PerformanceNote[]>();
  for (const [file, sql] of files) {
    const query = yield* performanceQuery(sql);
    if (!query) continue;
    const notes = yield* performanceNotes(query, tables, keys, (queries) =>
      Effect.gen(function* () {
        // The process starts with the first query that needs it.
        prober.open(schema, probe, join);
        const plans = yield* processResult(() =>
          prober.explain(schema, queries),
        );
        return plans ?? (yield* Effect.fail(new Error("No query plans")));
      }),
    );
    if (notes.length) found.set(file, notes);
  }
  return found;
});
