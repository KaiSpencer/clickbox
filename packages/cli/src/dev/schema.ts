import { AnalysisEngine, Database, type DatabaseError } from "@clickbox/core";
import { withFile } from "@clickbox/core/data-file";
import { classifyMigration, editorTokens } from "@clickbox/core/lexer";
import { adaptLocal } from "@clickbox/migrations/adapt";
import { fault } from "@clickbox/migrations/changes";
import { inPlaceChanges, migrationChanges } from "@clickbox/migrations/desired";
import { viewParts, withSecurity } from "@clickbox/migrations/definition";
import {
  checkOwnership,
  desiredSteps,
  localAnalysis,
} from "@clickbox/migrations/local";
import { activeTables } from "@clickbox/migrations/model";
import { externalSteps, load } from "@clickbox/migrations/source";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { runInside, type Server } from "./container.ts";
import type { Source } from "./files.ts";
import type { Seed } from "./seeds.ts";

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

export type Desired = {
  readonly statements: readonly (typeof Statement.Type)[];
  readonly notes: readonly string[];
  /** The tables that exist in the end. */
  readonly tables: readonly string[];
  /** Tables and views, if that is not the number of statements. */
  readonly objects?: number;
  readonly source?: Source;
};

/** The saved definitions as a single server can run them, checked offline. */
export const desired = Effect.fn("Dev.desired")(function* (
  migrations: string,
  source: Source = "schema",
) {
  const external = yield* externalSteps(migrations);
  const history = source === "migrations" ? yield* load(migrations) : [];
  yield* checkOwnership(external, history);
  const steps =
    source === "migrations"
      ? [...external, ...history]
      : yield* desiredSteps(migrations, external);
  const { local, adaptations } = yield* adaptLocal(steps);
  yield* AnalysisEngine.pipe(
    Effect.provide(localAnalysis(local, undefined, true, external.length > 0)),
  );
  const notes = adaptations.map(
    (note) => note.replace(/ \(.*\)$/, "") + " on this single server",
  );
  const statements: (typeof Statement.Type)[] = [];
  for (const [i, step] of steps.entries()) {
    let { sql } = local[i]!;
    // Replay also removes the schedule of a view, which a real server can run.
    if (step.kind === "view") {
      sql = step.sql;
      if ((yield* viewParts(sql))?.securityAt.length) {
        sql = yield* withSecurity(sql, "");
        notes.push(
          step.target + ": runs without its DEFINER or SQL SECURITY clause",
        );
      }
    }
    // A migration starts with a comment that names it. Messages show the first
    // line of a statement, so leave that out.
    if (history.length) {
      const [first] = yield* editorTokens(sql);
      sql = Buffer.from(sql).subarray(first!.begin).toString();
    }
    statements.push({ path: step.path, sql });
  }
  for (const { path, requires } of steps)
    if (requires)
      notes.push(
        path.split("/")[0] +
          ": its backfill " +
          requires +
          " does not run here, so tables can lack rows",
      );
  const tables = [...activeTables(steps)];
  const views = new Set<string>();
  for (const { kind, target } of steps)
    if (kind === "view") views.add(target);
    else if (kind === "dropView") views.delete(target);
  return {
    statements,
    notes: [...new Set(notes)],
    tables,
    objects: tables.length + views.size,
    source,
  } satisfies Desired;
});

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
type Statements = readonly (typeof Statement.Type)[];
/** Whether one server would run the same statements. */
export const same = (
  a: readonly (typeof Statement.Type)[],
  b: readonly (typeof Statement.Type)[],
) =>
  JSON.stringify(a.map((s) => s.sql)) === JSON.stringify(b.map((s) => s.sql));

// The path of a statement from migrations that says where the rows of an INSERT
// are, although schema/ has taken over. The definitions no longer show them.
const earlier = "earlier/";
const isEarlier = ({ path }: Statements[number]) => path.startsWith(earlier);

/** What to remember of these statements once schema/ takes over. */
const rowsFrom = Effect.fn("Dev.rowsFrom")(function* (statements: Statements) {
  const kinds = yield* Effect.forEach(statements, (s) =>
    // Everything in the history was classified before it ran.
    classifyMigration(s.sql).pipe(Effect.orDie),
  );
  if (!kinds.some(({ kind }) => kind === "insert")) return [];
  return statements
    .filter((_, i) =>
      /^(insert|view|renameTable|exchange.*)$/.test(kinds[i]!.kind),
    )
    .map((s) => ({ ...s, path: earlier + s.path }));
});

const Column = Schema.Struct({
  table: Schema.String,
  name: Schema.String,
  type: Schema.String,
});
type Planned = {
  readonly table: string;
  readonly column?: string;
};
/**
 * What the user changed in the database so that this plan could do something
 * else than planned. IF NOT EXISTS would silently take a column of theirs for
 * the planned one, and a new default would also change another type back.
 */
const conflicts = Effect.fn("Dev.conflicts")(function* (
  adds: readonly Planned[],
  modifies: readonly (Planned & { readonly type: string })[],
) {
  if (!adds.length && !modifies.length) return [];
  const found = yield* (yield* Database)
    .rows(
      `SELECT table, name, type FROM system.columns WHERE database = '${database}'`,
    )
    .pipe(Effect.flatMap(decode(Column)));
  const has = ({ table, column }: Planned) =>
    found.find(
      ({ table: other, name }) =>
        other === table &&
        // A column x.a also takes the name x.
        (!column || name === column || name.startsWith(column + ".")),
    );
  return [
    ...adds.flatMap((add) =>
      has(add)
        ? [
            (add.column ? add.table + "." + add.column : add.table) +
              ": this already exists here, but these definitions did not create it. To keep all other rows, remove or rename it yourself and restart clickbox dev.",
          ]
        : [],
    ),
    ...modifies.flatMap((change) => {
      const type = found.find(
        (c) => c.table === change.table && c.name === change.column,
      )?.type;
      return type === change.type
        ? []
        : [
            `${change.table}.${change.column}: this ${type ? "has the type " + type : "does not exist"} here, but the definitions made it ${change.type}. To continue without a reset, change it back yourself and restart clickbox dev. That can change values that do not fit.`,
          ];
    }),
  ];
});

/** A write failed, so the database matches no definitions. Never repeat it. */
export class Unfinished extends Schema.TaggedError<Unfinished>()("Unfinished", {
  path: Schema.String,
  reason: Schema.String,
}) {
  get message() {
    return this.path + ": " + this.reason + " The database is incomplete.";
  }
}

/** Only the server gives a reason. Without one, nobody knows what it did. */
const describe = (error: DatabaseError) =>
  (error.cause instanceof Error
    ? error.cause.message.split("\n")[0]!
    : (error.reason ?? "unknown error")) +
  (error.reason === undefined
    ? ". ClickHouse may have run this statement."
    : "");

const run = (path: string, effect: Effect.Effect<void, DatabaseError>) =>
  effect.pipe(
    Effect.mapError(
      (error) => new Unfinished({ path, reason: describe(error) }),
    ),
  );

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

/**
 * One write among several. The server can stop at any moment and another one
 * can take its port, so look again before each.
 */
const identified = (server: Server, path: string) =>
  verify(server, false).pipe(
    Effect.mapError(
      () =>
        new Unfinished({
          path,
          reason:
            "This was not run, because the server did not identify itself.",
        }),
    ),
  );
const write = (
  server: Server,
  path: string,
  effect: Effect.Effect<void, DatabaseError>,
) => Effect.andThen(identified(server, path), run(path, effect));

const entry = (
  db: Database["Service"],
  statements: Statements,
  position: number,
  phase: "creating" | "applied",
) =>
  // As data, because all definitions together can exceed the size limit of a
  // query.
  db.append(meta + ".applied", {
    position: String(position),
    phase,
    statements: JSON.stringify(statements),
  });

const stopped = Effect.sync(() =>
  console.error(
    "clickbox: Stopped before the database was complete. Run clickbox dev --reset to delete all local rows and create it again.",
  ),
);

/** Whether the history says that the database is incomplete. */
type Progress = { begun: boolean };
const begin = (
  progress: Progress,
  creating: Effect.Effect<void, DatabaseError>,
) =>
  Effect.suspend(() => {
    progress.begun = true;
    return run("history", creating);
  });

/** Reads what to load. This runs only if the database is created. */
export type Seeds = Effect.Effect<readonly Seed[], Error>;

/** The size of a table. Some engines, such as Kafka, cannot tell. */
const counted = (table: string) =>
  Effect.gen(function* () {
    const [found] = yield* (yield* Database)
      .rows("SELECT toString(count()) AS rows FROM `" + table + "`")
      .pipe(Effect.flatMap(decode(Schema.Struct({ rows: Schema.String }))));
    const rows = Number(found!.rows);
    return `${table} (${rows.toLocaleString("en-US")} ${rows === 1 ? "row" : "rows"})`;
  }).pipe(Effect.catch(() => Effect.succeed(table)));

const recreate = Effect.fn("Dev.recreate")(
  function* (
    progress: Progress,
    server: Server,
    wanted: Desired,
    position: number,
    reset: boolean,
    current: () => boolean,
    seeds: Seeds,
    /** What the database holds, if it is complete. */
    whole?: Statements,
  ) {
    const { statements } = wanted;
    const db = yield* Database;
    // Whatever is wrong with these files must show before anything is deleted.
    const loads = yield* seeds;
    yield* verify(server, false);
    if (!current()) return false;
    const creating = entry(db, statements, position + 1, "creating");
    if (reset) {
      yield* run("history", db.command(history));
      yield* identified(server, "history");
      yield* begin(progress, creating);
      // The last moment to notice that the user has changed their mind.
      yield* identified(server, "database");
      if (!current()) {
        // An incomplete database stays one.
        if (whole)
          yield* write(
            server,
            "history",
            entry(db, whole, position + 2, "applied"),
          );
        return false;
      }
      yield* run(
        "database",
        db.command(`DROP DATABASE IF EXISTS ${database} SYNC`),
      );
    } else yield* begin(progress, creating);
    yield* write(server, "database", db.command(`CREATE DATABASE ${database}`));
    yield* Effect.gen(function* () {
      const target = yield* Database;
      for (const { path, sql } of statements)
        yield* write(server, path, target.command(sql));
      for (const { path, table, inserts } of loads)
        for (const insert of inserts)
          yield* write(
            server,
            path,
            "file" in insert
              ? withFile(insert.file, (values) =>
                  target.insert!(table, values, insert.format),
                )
              : (insert.settings
                  ? target.withSettings!(insert.settings)
                  : target
                ).command(
                  insert.sql,
                  undefined,
                  insert.batch && {
                    offset: String(insert.batch.offset),
                    size: String(insert.batch.size),
                  },
                ),
          );
    }).pipe(connected(server, database));
    yield* write(
      server,
      "history",
      entry(db, statements, position + 2, "applied"),
    );
    progress.begun = false;
    return yield* Effect.forEach(
      [...new Set(loads.map((load) => load.table))],
      counted,
    ).pipe(connected(server, database));
  },
  (effect, progress) =>
    Effect.onInterrupt(effect, () => (progress.begun ? stopped : Effect.void)),
);

/**
 * Half of a change costs the user all local rows, so let it finish when the
 * session ends. A server that no longer answers must not hold up the exit.
 */
const finishing = <A, E, R>(
  change: Effect.Effect<A, E, R>,
  progress: Progress,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(change);
      return yield* restore(Fiber.join(fiber)).pipe(
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            for (let i = 0; i < 30 && !fiber.pollUnsafe(); i++)
              yield* Effect.sleep("100 millis");
            yield* Fiber.interrupt(fiber);
            const exit = yield* Fiber.await(fiber);
            if (exit._tag === "Failure" && progress.begun) yield* stopped;
          }),
        ),
      );
    }),
  );

/** Run statements that neither delete nor rewrite rows. */
const alter = Effect.fn("Dev.alter")(function* (
  progress: Progress,
  server: Server,
  wanted: Desired,
  position: number,
  statements: readonly string[],
  current: () => boolean,
  /** What the database holds. */
  whole: Statements,
) {
  const db = yield* Database;
  const kept = whole.filter(isEarlier);
  if (wanted.source !== "migrations")
    kept.push(...(yield* rowsFrom(whole.filter((s) => !isEarlier(s)))));
  const next = [...wanted.statements, ...kept];
  const applied = entry(db, next, position + 2, "applied");
  yield* verify(server, false);
  if (!current()) return false;
  if (!statements.length) {
    yield* run("history", applied);
    return true;
  }
  yield* begin(progress, entry(db, next, position + 1, "creating"));
  const done = yield* Effect.gen(function* () {
    const target = yield* Database;
    for (const [i, sql] of statements.entries()) {
      const path = sql.trim().split("\n")[0]!;
      yield* identified(server, path);
      // To undo an edit that was applied can cost all rows, so look once more.
      if (i === 0 && !current()) return false;
      yield* run(path, target.command(sql));
    }
    return true;
  }).pipe(connected(server, database));
  yield* write(
    server,
    "history",
    done ? applied : entry(db, whole, position + 2, "applied"),
  );
  return done;
}, finishing);

/** `reset` deletes all rows. `resetRisky` does so only for a risky change. */
export type Mode = "keep" | "reset" | "resetRisky";
export type Outcome =
  | { readonly is: "unchanged" }
  /** The files changed in the meantime, so the database is as it was. */
  | { readonly is: "superseded" }
  | { readonly is: "damaged" }
  | {
      readonly is: "created" | "reset";
      readonly reasons: readonly string[];
      /** Every table with seed files, and its number of rows. */
      readonly seeded: readonly string[];
    }
  | { readonly is: "risky"; readonly reasons: readonly string[] }
  | {
      readonly is: "altered";
      readonly statements: readonly string[];
      readonly notes: readonly string[];
    };

/** Make the database match these definitions, if it can keep its rows. */
export const apply = Effect.fn("Dev.apply")(function* (
  server: Server,
  wanted: Desired,
  mode: Mode,
  /** Whether the files still say this. Reading and planning take time. */
  current: () => boolean,
  seeds: Seeds = Effect.succeed([]),
) {
  const reset = mode === "reset";
  const progress: Progress = { begun: false };
  const outcome = (value: Outcome) => value;
  const known = yield* hasHistory;
  if (!known && !reset) return outcome({ is: "damaged" });
  const state = known ? yield* readState : undefined;
  const present = yield* exists;
  const position = Number(state?.position ?? 0);
  const whole =
    state?.phase === "applied" && present ? state.statements : undefined;
  if (!reset) {
    if (whole) {
      const base = whole.filter((s) => !isEarlier(s));
      if (same(base, wanted.statements))
        return outcome({ is: current() ? "unchanged" : "superseded" });
      const planned = yield* wanted.source === "migrations"
        ? migrationChanges(base, wanted.statements, whole.filter(isEarlier))
        : inPlaceChanges(base, wanted.statements);
      const changed = planned.safe
        ? yield* conflicts(planned.adds, planned.modifies)
        : [];
      const plan = changed.length
        ? { safe: false as const, reasons: changed }
        : planned;
      if (!current()) return outcome({ is: "superseded" });
      if (!plan.safe && mode === "keep")
        return outcome({ is: "risky", reasons: plan.reasons });
      if (plan.safe)
        return outcome(
          (yield* alter(
            progress,
            server,
            wanted,
            position,
            plan.statements,
            current,
            whole,
          ))
            ? { is: "altered", ...plan }
            : { is: "superseded" },
        );
      const seeded = yield* recreate(
        progress,
        server,
        wanted,
        position,
        true,
        current,
        seeds,
        whole,
      );
      return outcome(
        seeded
          ? { is: "reset", reasons: plan.reasons, seeded }
          : { is: "superseded" },
      );
    }
    // The outcome of an unfinished creation is unknown, so do not repeat it.
    // Even an empty database can get rows at any moment, because an application
    // may know the address from an earlier run. Only a reset deletes it.
    if (state || present) return outcome({ is: "damaged" });
  }
  const seeded = yield* recreate(
    progress,
    server,
    wanted,
    position,
    reset,
    current,
    seeds,
    whole,
  );
  return outcome(
    seeded
      ? { is: reset && present ? "reset" : "created", reasons: [], seeded }
      : { is: "superseded" },
  );
});
