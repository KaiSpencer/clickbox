import { AnalysisEngine, Database, type DatabaseError } from "@clickbox/core";
import { adaptLocal } from "@clickbox/migrations/adapt";
import { fault } from "@clickbox/migrations/changes";
import { viewParts, withSecurity } from "@clickbox/migrations/definition";
import { desiredSteps, localAnalysis } from "@clickbox/migrations/local";
import { externalSteps } from "@clickbox/migrations/source";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { runInside, type Server } from "./container.ts";

export const database = "dev";
const meta = "clickbox_dev";
const history = `CREATE TABLE IF NOT EXISTS ${meta}.applied (position UInt64, phase String, statements String) ENGINE = MergeTree ORDER BY position`;

const text = (value: string) =>
  "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
const decode = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.Array(schema));

/** Run against one database of this server, never against CLICKBOX_URL. */
export const connected = (server: Server, name = "default") => {
  const url = new URL(server.url);
  url.pathname = "/" + name;
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(Database.connection(true)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({ CLICKBOX_URL: url.href }),
      ),
    );
};

export const ready = Effect.gen(function* () {
  yield* (yield* Database).rows("SELECT 1 AS ready");
}).pipe(
  Effect.retry(Schedule.spaced("200 millis")),
  Effect.timeoutOrElse({
    duration: "60 seconds",
    orElse: () =>
      Effect.fail(
        Error("ClickHouse did not answer within 60 seconds. Is Docker local?"),
      ),
  }),
);

/**
 * Prove that this is our server before anything writes to it. A server with
 * data or a history but no marker, or with another marker, is refused. With
 * `initialize`, an empty server gets its marker through `docker exec`, never
 * through the address.
 */
export const verify = Effect.fn("Dev.verify")(function* (
  server: Server,
  initialize: boolean,
) {
  const db = yield* Database;
  const refuse = (reason: string) =>
    fault(
      "ClickHouse on port " + server.port,
      reason +
        " Nothing was changed. To delete it and start again, run clickbox dev remove. That also deletes the data of every other ClickHouse release of this project.",
    );
  const [state] = yield* db
    .rows(
      `SELECT countIf(database = '${meta}' AND name = 'project') AS marked, countIf(database != '${meta}' OR total_rows > 0) AS tables FROM system.tables WHERE database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')`,
    )
    .pipe(
      Effect.flatMap(
        decode(
          Schema.Struct({
            marked: Schema.Union([Schema.Number, Schema.String]),
            tables: Schema.Union([Schema.Number, Schema.String]),
          }),
        ),
      ),
    );
  const [other] = yield* db.rows(
    `SELECT name FROM system.databases WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema', 'default', '${meta}') LIMIT 1`,
  );
  if (!Number(state!.marked)) {
    if (!initialize || Number(state!.tables) || other)
      return yield* refuse("It has no Clickbox marker.");
    yield* runInside(
      server.id,
      `CREATE DATABASE IF NOT EXISTS ${meta};
${history};
CREATE TABLE ${meta}.project ENGINE = MergeTree ORDER BY id AS SELECT ${text(server.marker.id)} AS id, ${text(server.marker.project)} AS project;`,
    ).pipe(
      Effect.mapError((error) =>
        fault(
          "ClickHouse on port " + server.port,
          error.message +
            ". It may be prepared only in part. It has no rows yet. To start again, run clickbox dev remove. That also deletes the data of every other ClickHouse release of this project.",
        ),
      ),
    );
  }
  const markers = yield* db
    .rows(`SELECT id, project FROM ${meta}.project`)
    .pipe(
      Effect.flatMap(
        decode(Schema.Struct({ id: Schema.String, project: Schema.String })),
      ),
    );
  if (
    !server.marker.id ||
    markers.length !== 1 ||
    markers[0]!.id !== server.marker.id ||
    markers[0]!.project !== server.marker.project
  )
    return yield* refuse(
      markers.length === 1
        ? "Its marker belongs to " + markers[0]!.project + "."
        : "Its marker is not valid.",
    );
});

const Statement = Schema.Struct({ path: Schema.String, sql: Schema.String });

/** The saved definitions as a single server can run them, checked offline. */
export const desired = Effect.fn("Dev.desired")(function* (migrations: string) {
  const external = yield* externalSteps(migrations);
  const steps = yield* desiredSteps(migrations, external);
  const { local, adaptations } = yield* adaptLocal(steps);
  yield* AnalysisEngine.pipe(
    Effect.provide(localAnalysis(local, undefined, true, external.length > 0)),
  );
  const notes = adaptations.map(
    (note) => note.replace(/ \(.*\)$/, "") + " on this single server",
  );
  const statements: (typeof Statement.Type)[] = [];
  for (const [i, step] of steps.entries()) {
    let sql = local[i]!.sql;
    // Replay also removes the schedule of a view, which a real server can run.
    if (step.kind === "view") {
      sql = step.sql;
      if ((yield* viewParts(sql))?.security) {
        sql = yield* withSecurity(sql, "");
        notes.push(
          step.target + ": runs without its DEFINER or SQL SECURITY clause",
        );
      }
    }
    statements.push({ path: step.path, sql });
  }
  return { statements, notes };
});
export type Desired = Effect.Success<ReturnType<typeof desired>>;

const Row = Schema.Struct({
  position: Schema.Union([Schema.String, Schema.Number]),
  phase: Schema.Literals(["creating", "applied"]),
  statements: Schema.fromJsonString(Schema.Array(Statement)),
});
const readState = Effect.gen(function* () {
  const [last] = yield* (yield* Database)
    .rows(
      `SELECT position, phase, statements FROM ${meta}.applied ORDER BY position DESC LIMIT 1`,
    )
    .pipe(Effect.flatMap(decode(Row)));
  return last;
});
const same = (
  a: readonly (typeof Statement.Type)[],
  b: readonly (typeof Statement.Type)[],
) =>
  JSON.stringify(a.map((s) => s.sql)) === JSON.stringify(b.map((s) => s.sql));

/** Only the server gives a reason. Without one, nobody knows what it did. */
const describe = (error: DatabaseError) =>
  (error.cause instanceof Error
    ? error.cause.message.split("\n")[0]!
    : (error.reason ?? "unknown error")) +
  (error.reason === undefined
    ? ". ClickHouse may have run this statement."
    : "") +
  " The database is incomplete. Run clickbox dev --reset to delete all local rows and create it again.";

const run = (path: string, effect: Effect.Effect<void, DatabaseError>) =>
  effect.pipe(Effect.mapError((error) => fault(path, describe(error))));

const exists = Effect.gen(function* () {
  const found = yield* (yield* Database).rows(
    `SELECT name FROM system.databases WHERE name = '${database}'`,
  );
  return found.length > 0;
});

const hasHistory = Effect.gen(function* () {
  const found = yield* (yield* Database).rows(
    `SELECT name FROM system.tables WHERE database = '${meta}' AND name = 'applied'`,
  );
  return found.length > 0;
});

/**
 * Whether the last creation finished. Until then nobody gets the address. A
 * reset can run at the same time. It writes to the history before it deletes
 * anything, so an unchanged history means that the database was whole.
 */
export const complete = Effect.gen(function* () {
  if (!(yield* hasHistory)) return false;
  const before = yield* readState;
  if (before?.phase !== "applied" || !(yield* exists)) return false;
  const after = yield* readState;
  return after?.phase === "applied" && after.position === before.position;
});

const recreate = Effect.fn("Dev.recreate")(
  function* (
    server: Server,
    { statements }: Desired,
    position: number,
    reset: boolean,
  ) {
    const db = yield* Database;
    const record = (offset: number, phase: string) =>
      run(
        "history",
        // As data, because all definitions together can exceed the size limit
        // of a query.
        db.append(meta + ".applied", {
          position: String(position + offset),
          phase,
          statements: JSON.stringify(statements),
        }),
      );
    yield* record(1, "creating");
    if (reset)
      yield* run(
        "database",
        db.command(`DROP DATABASE IF EXISTS ${database} SYNC`),
      );
    yield* run("database", db.command(`CREATE DATABASE ${database}`));
    yield* Effect.gen(function* () {
      const target = yield* Database;
      for (const { path, sql } of statements)
        yield* run(path, target.command(sql));
    }).pipe(connected(server, database));
    yield* record(2, "applied");
  },
  Effect.onInterrupt(() =>
    Effect.sync(() =>
      console.error(
        "clickbox: Stopped before the database was complete. Run clickbox dev --reset to create it again.",
      ),
    ),
  ),
);

export const apply = Effect.fn("Dev.apply")(function* (
  server: Server,
  wanted: Desired,
  reset: boolean,
) {
  if (reset) yield* run("history", (yield* Database).command(history));
  else if (!(yield* hasHistory)) return "damaged" as const;
  const state = yield* readState;
  const present = yield* exists;
  if (!reset) {
    if (state?.phase === "applied" && present)
      return same(state.statements, wanted.statements)
        ? ("unchanged" as const)
        : ("outdated" as const);
    // The outcome of an unfinished creation is unknown, so do not repeat it.
    // Even an empty database can get rows at any moment, because an application
    // may know the address from an earlier run. Only a reset deletes it.
    if (state || present) return "damaged" as const;
  }
  yield* recreate(server, wanted, Number(state?.position ?? 0), reset);
  return reset && present ? ("reset" as const) : ("created" as const);
});
