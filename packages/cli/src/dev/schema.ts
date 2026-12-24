import { AnalysisEngine, Database, type DatabaseError } from "@clickbox/core";
import { withFile } from "@clickbox/core/data-file";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import { adaptLocal } from "@clickbox/migrations/adapt";
import { fault, InvalidMigration } from "@clickbox/migrations/changes";
import { inPlaceChanges, migrationChanges } from "@clickbox/migrations/desired";
import {
  emptyDictionary,
  securityOf,
  withSecurity,
} from "@clickbox/migrations/definition";
import { asPlanned, createdUuid } from "@clickbox/migrations/deploy";
import { blockedBy, separately, waiting } from "@clickbox/migrations/leftovers";
import {
  checkOwnership,
  desiredSteps,
  localAnalysis,
} from "@clickbox/migrations/local";
import { shownStatement } from "@clickbox/migrations/hidden";
import { activeTables } from "@clickbox/migrations/model";
import { externalSteps, load } from "@clickbox/migrations/source";
import { groupsRows } from "@clickbox/migrations/validate";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { runInside, type Server } from "./container.ts";
import type { Source } from "./files.ts";
import type { Seed } from "./seeds.ts";
import { createdBy, creates } from "@clickbox/migrations/objects";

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
      Effect.provide(Database.connection()),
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
  /** Notes that are only true once the database has these definitions. */
  readonly remarks?: readonly string[];
  /** The tables that exist in the end. */
  readonly tables: readonly string[];
  /** Tables, views and dictionaries, if that is not the number of statements. */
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
    // The history keeps the source of a dictionary, so that an edit is noticed.
    if (step.kind === "dictionary") sql = step.sql;
    // Replay also removes the schedule of a view, which a real server can run.
    if (creates(step, "view", "materialized view")) {
      sql = step.sql;
      const clauses = yield* securityOf(sql);
      if (clauses?.securityAt.length) {
        sql = yield* withSecurity(sql, "");
        // Everybody has the same rights here, so INVOKER changes nothing.
        if (clauses.type !== "INVOKER")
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
  // Views and dictionaries. One can take the name of another that was dropped.
  const others = new Map<string, string>();
  for (const { kind, target } of steps) {
    const object = createdBy(kind);
    if (object && object !== "table") others.set(target, kind);
    else if (/^drop(View|Dictionary)$/.test(kind)) others.delete(target);
  }
  const remarks = [...others]
    .filter(([, kind]) => kind === "dictionary")
    .map(
      ([name]) =>
        name +
        ": this dictionary is empty here, because clickbox dev does not connect to its source. Lookups return the default values",
    );
  return {
    statements,
    notes: [...new Set(notes)],
    remarks,
    tables,
    objects: tables.length + others.size,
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

/** What these statements come from. `external/` belongs to both sources. */
const sourceOf = (statements: Statements): Source | undefined => {
  const own = statements.find(({ path }) => !path.startsWith("../external/"));
  return own && (own.path.startsWith("../schema/") ? "schema" : "migrations");
};

const Column = Schema.Struct({
  part: Schema.optional(Schema.Literals(["index", "projection"])),
  table: Schema.String,
  name: Schema.String,
  type: Schema.String,
});
type Planned = {
  readonly table: string;
  /** Or the name of an index or a projection, if `part` says so. */
  readonly column?: string;
  readonly part?: "index" | "projection";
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
  const found: (typeof Column.Type)[] = [];
  found.push(
    ...(yield* (yield* Database)
      .rows(
        // ClickHouse lists no columns for a view with parameters. An alias here
        // would hide the column that it is named after.
        `SELECT table, name, type FROM system.columns WHERE database = '${database}' UNION ALL SELECT name, '', '' FROM system.tables WHERE database = '${database}'`,
      )
      .pipe(Effect.flatMap(decode(Column)))),
  );
  if (adds.some((add) => add.part))
    for (const [part, source] of [
      ["index", "data_skipping_indices"],
      ["projection", "projections"],
    ] as const)
      found.push(
        ...(yield* (yield* Database)
          .rows(
            `SELECT '${part}' AS part, table, name, '' AS type FROM system.${source} WHERE database = '${database}'`,
          )
          .pipe(Effect.flatMap(decode(Column)))),
      );
  const has = ({ table, column, part }: Planned) =>
    found.find(
      ({ table: other, name, part: kind }) =>
        other === table &&
        kind === part &&
        // A column x.a also takes the name x.
        (!column ||
          name === column ||
          (!part && name.startsWith(column + "."))),
    );
  return [
    ...adds.flatMap((add) =>
      has(add)
        ? [
            (add.part ? add.part + " " : "") +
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

const Table = Schema.Struct({
  name: Schema.String,
  engine: Schema.String,
  sql: DefinitionText,
});
/**
 * Tables that the user replaced or changed so that merges could now change rows
 * after a statement of this plan. The plan knows only the definitions.
 */
const merging = Effect.fn("Dev.merging")(function* (
  expected: readonly { readonly table: string; readonly engine: string }[],
) {
  if (!expected.length) return [];
  const live = yield* (yield* Database)
    .rows(
      `SELECT name, engine, ${definitionText("create_table_query")} AS sql FROM system.tables WHERE database = '${database}' AND name IN (${expected.map(({ table }) => text(table)).join(", ")})`,
    )
    .pipe(Effect.flatMap(decode(Table)));
  return yield* Effect.forEach(
    expected,
    Effect.fnUntraced(function* ({ table, engine }) {
      const found = live.find(({ name }) => name === table);
      if (found?.engine !== engine)
        return [
          `${table}: this ${found ? "has the engine " + found.engine : "does not exist"} here, but the definitions made it ${engine}. To continue without a reset, change it back yourself and restart clickbox dev.`,
        ];
      const groups = yield* parseSql(found.sql).pipe(
        Effect.map(groupsRows),
        // Nobody knows what its merges do.
        Effect.catch(() => Effect.succeed(undefined)),
      );
      return groups === false
        ? []
        : [
            groups
              ? `${table}: this has a TTL with GROUP BY here, but not in the definitions. To continue without a reset, remove it yourself and restart clickbox dev.`
              : `${table}: Clickbox cannot read the definition that this has here, so merges could change rows.`,
          ];
    }),
  ).pipe(Effect.map((reasons) => reasons.flat()));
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

const because = (error: Error) =>
  error instanceof InvalidMigration ? error.reason : error.message;

/**
 * ClickHouse refused to create this, because something has the name by now. Any
 * other statement can fail with the same code after it stored rows, such as an
 * INSERT whose rows reach a view that throws it.
 */
const collided = (kind: string, { reason }: DatabaseError) =>
  // Not for a dictionary.
  ["table", "view", "materialized view"].includes(createdBy(kind) ?? "") &&
  reason === "TABLE_ALREADY_EXISTS";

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
        yield* write(
          server,
          path,
          // The source of a dictionary can be another server.
          target.command(yield* emptyDictionary(sql)),
        );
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

/**
 * Run statements that neither delete nor rewrite rows. Gives a reason if the
 * first one cannot run after all, and nothing has changed then.
 */
const alter = Effect.fn("Dev.alter")(function* (
  progress: Progress,
  server: Server,
  wanted: Desired,
  position: number,
  statements: readonly string[],
  /** The ordinary views that these statements create, replace or drop. */
  views: { names: readonly string[]; found: ReadonlyMap<string, Found> },
  current: () => boolean,
  /** What the database holds. */
  whole: Statements,
) {
  const db = yield* Database;
  const applied = entry(db, wanted.statements, position + 2, "applied");
  yield* verify(server, false);
  if (!current()) return "superseded";
  if (!statements.length) {
    yield* run("history", applied);
    return "done";
  }
  const steps = yield* separately(statements);
  const uuids = new Map(
    [...views.found].map(([name, { uuid }]) => [name, uuid]),
  );
  const ordinary = (step: (typeof steps)[number]) =>
    (step.kind === "ordinaryView" || step.kind === "dropView") &&
    views.names.includes(step.target)
      ? step
      : undefined;
  yield* begin(
    progress,
    entry(db, wanted.statements, position + 1, "creating"),
  );
  const done = yield* Effect.gen(function* () {
    for (const [i, sql] of statements.entries()) {
      const path = yield* shownStatement(sql);
      yield* identified(server, path);
      // To undo an edit that was applied can cost all rows, so look once more.
      if (i === 0 && !current()) return "superseded";
      const view = ordinary(steps[i]!);
      const checked = yield* Effect.result(
        Effect.gen(function* () {
          // The same check as in a deployment, for what somebody did since then.
          if (view) yield* asPlanned(view, uuids.get(view.target));
          const sender = yield* waiting(steps[i]!);
          if (sender.refused !== undefined)
            return yield* fault(path, sender.refused);
          return sender.db;
        }),
      );
      if (checked._tag === "Failure") {
        const reason = because(checked.failure);
        if (i === 0) return { refused: path + ": " + reason };
        return yield* new Unfinished({ path, reason });
      }
      const sent = yield* Effect.result(checked.success.command(sql));
      if (sent._tag === "Failure") {
        const error = sent.failure;
        const taken = collided(steps[i]!.kind, error);
        const reason =
          describe(error) +
          (taken
            ? " These definitions did not create what has the name now."
            : "");
        // This statement changed nothing, and there was none before it.
        if (taken && i === 0)
          return {
            refused: `${path}: ${reason} To continue without a reset, remove or rename it yourself and restart clickbox dev.`,
          };
        return yield* new Unfinished({
          path,
          reason:
            reason +
            (taken
              ? " A reset deletes it too, so first copy what you want to keep to another database."
              : ""),
        });
      }
      if (!view) continue;
      if (view.kind === "dropView") uuids.delete(view.target);
      else
        uuids.set(
          view.target,
          yield* createdUuid(path, view.target, "View").pipe(
            Effect.mapError(
              (error) =>
                new Unfinished({
                  path,
                  // That command looks at another server.
                  reason: because(error).replace(" Inspect schema diff.", ""),
                }),
            ),
          ),
        );
    }
    return "done";
  }).pipe(connected(server, database));
  yield* write(
    server,
    "history",
    done === "done" ? applied : entry(db, whole, position + 2, "applied"),
  );
  return done;
}, finishing);

type Found = { readonly engine: string; readonly uuid: string };
/** What has the names of these ordinary views now. */
const existing = Effect.fn("Dev.existing")(function* (
  views: readonly string[],
) {
  if (!views.length) return new Map<string, Found>();
  const rows = yield* (yield* Database)
    .rows(
      `SELECT name, engine, toString(uuid) AS uuid FROM system.tables WHERE database = '${database}' AND name IN (${views.map(text).join(", ")}) ORDER BY name`,
    )
    .pipe(
      Effect.flatMap(
        decode(
          Schema.Struct({
            name: Schema.String,
            engine: Schema.String,
            uuid: Schema.String,
          }),
        ),
      ),
    );
  return new Map<string, Found>(
    rows.map(({ name, ...found }) => [name, found]),
  );
});
/**
 * Someone can drop a view by hand and create a table with its name.
 * CREATE OR REPLACE VIEW would delete that table without an error.
 */
const taken = (views: ReadonlyMap<string, Found>) =>
  [...views].flatMap(([name, { engine }]) =>
    engine === "View"
      ? []
      : [
          `${name}: something in the database has this name and is not an ordinary view. The change could delete it with all its rows.`,
        ],
  );
/**
 * Leaves out each DROP VIEW of a view that is already gone. Its UUID is not
 * known, so it could delete one that somebody creates in the meantime.
 */
const needed = Effect.fn("Dev.needed")(function* (
  statements: readonly string[],
  views: readonly string[],
  found: ReadonlyMap<string, Found>,
) {
  const gone = new Set(views.filter((name) => !found.has(name)));
  if (!gone.size) return { statements, notes: [] };
  const steps = yield* separately(statements);
  const notes: string[] = [];
  const kept = statements.filter((sql, i) => {
    const { kind, target } = steps[i]!;
    if (kind === "ordinaryView") gone.delete(target);
    if (kind !== "dropView" || !gone.has(target)) return true;
    notes.push(`${target}: not dropped, because it is already gone.`);
    gone.delete(target);
    return false;
  });
  return { statements: kept, notes };
});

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
  | {
      readonly is: "risky";
      readonly reasons: readonly string[];
      /** How to keep the rows, if there is another way than a reset. */
      readonly advice?: string | undefined;
    }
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
      const { source = "schema" } = wanted;
      const switched = (sourceOf(whole) ?? source) !== source;
      if (!switched && same(whole, wanted.statements))
        return outcome({ is: current() ? "unchanged" : "superseded" });
      const plan = switched
        ? {
            safe: false as const,
            reasons: [
              source === "schema"
                ? "The database was created from your migrations, but Clickbox now uses schema/."
                : "The database was created from schema/, but Clickbox now uses your migrations.",
            ],
            advice:
              source === "schema"
                ? "To keep them, stop this and remove schema/ again."
                : "To keep them, stop this and restore schema/.",
          }
        : yield* (source === "migrations" ? migrationChanges : inPlaceChanges)(
            whole,
            wanted.statements,
          );
      const views = plan.safe
        ? // A new name must be free, now and right before its statement.
          yield* existing(
            plan.views.filter(
              (name) =>
                !plan.adds.some(
                  ({ table, column }) => table === name && !column,
                ),
            ),
          )
        : new Map<string, Found>();
      const reasons = plan.safe
        ? [
            ...(yield* conflicts(plan.adds, plan.modifies)),
            ...(yield* merging(plan.engines)),
            ...taken(views),
            ...(yield* blockedBy(plan.statements, plan.adds).pipe(
              connected(server, database),
            )),
          ]
        : plan.reasons;
      if (!current()) return outcome({ is: "superseded" });
      if (reasons.length && mode === "keep")
        return outcome({
          is: "risky",
          reasons,
          advice: "advice" in plan ? plan.advice : undefined,
        });
      if (plan.safe && !reasons.length) {
        const { statements, notes } = yield* needed(
          plan.statements,
          plan.views,
          views,
        );
        const done = yield* alter(
          progress,
          server,
          wanted,
          position,
          statements,
          { names: plan.views, found: views },
          current,
          whole,
        );
        if (typeof done === "object")
          return outcome({ is: "risky", reasons: [done.refused] });
        return outcome(
          done === "done"
            ? {
                is: "altered",
                ...plan,
                statements,
                notes: [...notes, ...plan.notes],
              }
            : { is: "superseded" },
        );
      }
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
        seeded ? { is: "reset", reasons, seeded } : { is: "superseded" },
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
