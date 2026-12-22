// Child process for performance notes. It holds a copy of the schema with one
// placeholder row in each table, because ClickHouse reports no index
// conditions for an empty table. A separate process keeps those rows out of
// analysis, and chDB allows one session per process.
import { AnalysisEngine, Database, restrictAnalysis } from "@clickbox/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { rmSync } from "node:fs";
import type { ProbeQuery, ProbeTable } from "./performance.ts";
import type { ProbeRequest, ProbeResponse } from "./prober.ts";

const quote = (name: string) =>
  "`" + name.replaceAll("\\", "\\\\").replaceAll("`", "\\`") + "`";
const column = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ name: Schema.String })]),
);
const explained = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({ explain: Schema.fromJsonString(Schema.Unknown) }),
  ]),
);

const fill = Effect.fn("Probe.fill")(function* (table: ProbeTable) {
  const db = yield* Database;
  yield* db.command(table.ddl);
  // A collapsing table rejects a zero sign.
  const sign = /^(?:Versioned)?CollapsingMergeTree\((\w+)/.exec(
    table.engine_full,
  )?.[1];
  const [first] = yield* column(
    yield* db.rows(
      "SELECT name FROM system.columns WHERE database = currentDatabase() AND table = {table:String} AND default_kind IN ('', 'DEFAULT') ORDER BY position LIMIT 1",
      { table: table.name },
    ),
  );
  // A summing table would drop its all-zero row on insert.
  yield* db.command(
    "INSERT INTO " +
      quote(table.name) +
      " (" +
      quote(sign ?? first.name) +
      ") SETTINGS optimize_on_insert = 0 VALUES (" +
      (sign ? "1" : "DEFAULT") +
      ")",
  );
});

const engine = (tables: readonly ProbeTable[], joinUseNulls: boolean) =>
  Layer.effect(AnalysisEngine)(
    Effect.gen(function* () {
      const db = yield* Database;
      // Merges could remove a placeholder row.
      yield* db.command("SYSTEM STOP MERGES");
      // A table that fails, such as one with a CHECK constraint, gets no notes.
      for (const table of tables) yield* Effect.ignore(fill(table));
      return yield* restrictAnalysis(db, joinUseNulls);
    }),
  ).pipe(Layer.provide(Database.chdb));

const explain = Effect.fn("Probe.explain")(function* (
  queries: readonly ProbeQuery[],
) {
  const db = yield* AnalysisEngine;
  return yield* Effect.forEach(queries, ({ sql, params }) =>
    db.rows("EXPLAIN json = 1, indexes = 1, actions = 1\n" + sql, params).pipe(
      Effect.flatMap(explained),
      Effect.map(([row]) => row.explain),
      // One query that cannot be planned says nothing about others.
      Effect.orElseSucceed(() => null),
    ),
  );
});

let runtime: ManagedRuntime.ManagedRuntime<AnalysisEngine, unknown> | undefined;
// The parent disconnects to stop this process, and so does a parent that
// crashed. That one cannot remove the temporary directory it made.
const directory = process.argv[2];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  void Promise.resolve(runtime?.dispose()).finally(() => {
    try {
      if (directory) rmSync(directory, { recursive: true, force: true });
    } finally {
      process.exit(code);
    }
  });
}
process.on("disconnect", () => stop());

let queue: Promise<unknown> = Promise.resolve();
process.on("message", (request: ProbeRequest) => {
  if (stopping) return;
  if ("tables" in request) {
    runtime ??= ManagedRuntime.make(
      engine(request.tables, request.joinUseNulls),
    );
    // Build the tables now, not with the first query.
    queue = runtime.runPromise(AnalysisEngine);
  } else {
    const { id, queries } = request;
    queue = queue
      .then(() => runtime?.runPromise(explain(queries)))
      .then((plans) => {
        if (plans && process.connected)
          process.send!({ id, plans } satisfies ProbeResponse);
      });
  }
  void queue.catch(() => stop(1));
});
