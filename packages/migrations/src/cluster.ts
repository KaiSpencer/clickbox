import { Database, type DatabaseError } from "@clickbox/core";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { serverException } from "./attempt.ts";
import { fault, type InvalidMigration } from "./changes.ts";
import {
  backfillTable,
  JournalName,
  JournalReplicas,
  MigrationJournal,
  SharedJournal,
} from "./journal.ts";
import { singleSteps, type SingleStep } from "./model.ts";
import { rejectedGrant } from "./plan.ts";
import { readParts } from "./projection-parts.ts";
import { isCloud } from "./replicas.ts";
import { isReplicated, replicatedState } from "./replicated.ts";
import type { MigrationSteps } from "./source.ts";
import type { ViewEdges } from "./validate.ts";

// Projects with replicated tables, in a Replicated database on servers that
// people run themselves. All replicas share the tables and the history, and any
// of them can answer. The reasons are in docs/contributing/migration-design.md.

type Step = MigrationSteps[number];
// A reset of `schema push` has no kind.
type Sent = Pick<Step, "path" | "target" | "sql"> & {
  readonly kind?: Step["kind"] | undefined;
};
const partsOf = (step: Sent) =>
  step.kind === undefined ? [] : singleSteps([step as Step]);
const isCommand = (step: Sent) =>
  step.kind === "materializeProjection" || step.kind === "clearProjection";
/** The mutations that do exactly what this statement does, and nothing else. */
const sameCommand = Effect.fn("Cluster.sameCommand")(function* <
  T extends { readonly value: string },
>(step: Sent, all: readonly T[]) {
  const wanted = yield* readParts(step.sql);
  const found: T[] = [];
  if (!wanted) return found;
  for (const node of all) {
    const command = unescaped(
      /^commands: ([^\n]*)/m.exec(node.value)?.[1] ?? "",
    ).replace(/^\(([^]*)\)$/, "$1");
    const is = yield* readParts("ALTER TABLE t " + command);
    if (is?.name === wanted.name && is.clears === wanted.clears)
      found.push(node);
  }
  return found;
});
// Keeper has no `\xFF`: that is how DefinitionText writes a byte that is not UTF-8.
const unescaped = (text: string) =>
  text.replace(/\\(?:x[89A-F][0-9A-F]|([^]))/g, (whole, c?: string) =>
    c === undefined
      ? whole
      : ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", 0: "\0" }[c] ?? c),
  );
const guide =
  "See https://clickbox.dev/docs/migration-reference#replicated-tables";
export const keeperGrant = "SELECT ON system.zookeeper";

/**
 * What proves that every server has a change. Each statement is an entry of the
 * DDL log, and each server marks there that it has run it. "log" needs only that:
 * the server then has the new definition. "table" are those that a server can call
 * done while its replication queue still holds the change. They move the version
 * of the table in Keeper, and every replica must reach it. "mutation" also change
 * the stored parts, and every replica must have finished that mutation. If you are
 * not sure about a new kind, use "mutation": a change then stays open if nothing
 * shows whether there was one. "command" are not in the DDL log or do not need it:
 * they change no definition and give the same result twice, so any later mutation
 * with the same command proves them. "rows" is not in the DDL log either: the
 * answer, or the query log of the server that ran it, proves that ClickHouse wrote
 * the rows, and then every replica must have fetched them. Without a proof, Clickbox
 * does not send the statement. Two-server tests check this list on each ClickHouse
 * version.
 */
export const proofs = {
  create: "log",
  view: "log",
  storedView: "log",
  ordinaryView: "log",
  dictionary: "log",
  renameTable: "log",
  dropTable: "log",
  dropView: "log",
  dropDictionary: "log",
  modifyQuery: "log",
  modifyRefresh: "log",
  modifySetting: "log",
  resetSetting: "log",
  modifyComment: "log",
  commentColumn: "log",
  addColumn: "table",
  dropColumn: "mutation",
  // If it rewrites stored values, proofOf says "mutation".
  modifyColumn: "table",
  renameColumn: "mutation",
  modifyCodec: "table",
  modifyColumnTTL: "mutation",
  removeColumnTTL: "table",
  modifyTTL: "mutation",
  removeTTL: "table",
  addIndex: "table",
  dropIndex: "mutation",
  addProjection: "table",
  dropProjection: "mutation",
  insert: "rows",
  // The DDL log proves nothing about this, also not for a plain table.
  exchangeTables: undefined,
  materializeProjection: "command",
  clearProjection: "command",
} as const satisfies {
  readonly [K in SingleStep["kind"]]:
    | "log"
    | "table"
    | "mutation"
    | "command"
    | "rows"
    | undefined;
};
/** `rewrites` has the type changes that rewrite rows. Without it, all of them count. */
export const proofOf = (
  { kind, path }: Pick<SingleStep, "kind" | "path">,
  rewrites?: ReadonlySet<string>,
) =>
  kind === "modifyColumn" && (!rewrites || rewrites.has(path))
    ? "mutation"
    : proofs[kind];
const unnamed =
  " Do not send the statement again, and leave the attempt as it is. No released version of Clickbox can have made it.";
/** What to check after somebody stopped a mutation. */
export const repair =
  "https://clickbox.dev/docs/recovery#a-stopped-change-of-a-replicated-table";
/** How to finish MATERIALIZE or CLEAR PROJECTION. */
export const byHand =
  "https://clickbox.dev/docs/recovery#projections-of-replicated-tables";

/** How long to wait for all replicas to have a change. Then the attempt stays open. */
export const ReplicaWait = Context.Reference<number>("clickbox/ReplicaWait", {
  defaultValue: () => 5 * 60_000,
});

const rowsOf = <S extends Schema.Top>(row: S) =>
  Schema.decodeUnknownEffect(Schema.Array(row));
const literal = (text: string) => "'" + text.replace(/[\\']/g, "\\$&") + "'";
const nodes = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  value: DefinitionText,
  version: Schema.String,
  children: Schema.String,
});
// Fails without the grant, and if the server cannot reach Keeper.
const keeper = Effect.fn("Cluster.keeper")(function* (
  paths: readonly string[],
) {
  if (!paths.length) return [];
  return yield* rowsOf(nodes)(
    yield* (yield* Database).rows(
      `SELECT path, name, ${definitionText("z.value")} AS value, toString(version) AS version, toString(numChildren) AS children FROM system.zookeeper AS z WHERE path IN (${paths.map(literal).join(",")})`,
    ),
  );
});

const accepted = "ClickHouse accepted this INSERT.";
/** Attempts that only wait for the replicas. No statement ever has such an ID. */
export const neverSent = "ready-";
// The path of a list in Keeper, how many entries it has, and its last change.
const Listed = Schema.Tuple([Schema.String, Schema.String, Schema.String]);
/**
 * The entries that a list had when its size was read, before the list itself. None
 * if some are missing, because a row policy can hide them. An entry that came later
 * must not make up for one. The third value of an entry is the transaction that
 * created it.
 */
const listed = <E extends readonly [string, string, string, ...unknown[]]>(
  top: typeof Listed.Type | undefined,
  entries: readonly E[],
) => {
  if (!top) return undefined;
  const then = entries.filter(([, , at]) => BigInt(at) <= BigInt(top[2]));
  return then.length === Number(top[1]) ? then : undefined;
};
// What the log of a Replicated database says about one statement.
const inLog = Effect.fn("Cluster.inLog")(function* (
  step: Sent,
  attempt: string,
) {
  const db = yield* Database;
  const [database] = yield* rowsOf(Schema.Struct({ log: Schema.String }))(
    yield* db.rows(
      "SELECT concat(zookeeper_path,'/log') AS log FROM system.database_replicas WHERE database=currentDatabase()",
    ),
  );
  if (!database) return yield* fault(step.path, "Cannot find the DDL log.");
  const { log } = database;
  const entries = (yield* keeper([log])).filter((e) =>
    e.value.split("\n").includes("initial_query_id: " + attempt),
  );
  // ClickHouse removes old entries, so this does not mean that it never ran.
  if (!entries.length) return { is: "missing" } as const;
  const [entry] = entries;
  const [{ sql }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ sql: DefinitionText })]),
  )(
    yield* db.rows(
      `SELECT ${definitionText("f")} AS sql FROM (SELECT formatQuerySingleLine({sql:String}) AS f)`,
      { sql: step.sql.replace(/[\s;]+$/, "") },
    ),
  );
  const logged = unescaped(/^query: ([^\n]*)/m.exec(entry!.value)?.[1] ?? "");
  // Only Clickbox sends this random ID, and only once, so it identifies the
  // statement. The kind and the name are a check against mistakes. The text of a
  // logged CREATE is not ours: the server adds a UUID, and columns to a view.
  const head = logged.startsWith("CREATE ")
    ? logged.split(" UUID '")[0]!
    : logged.split(" ", 3).join(" ");
  if (entries.length > 1 || !(sql + " ").startsWith(head + " "))
    return yield* fault(
      step.path,
      "The DDL log has another statement with the ID of this attempt, so Clickbox cannot tell what happened to it.",
    );
  const path = log + "/" + entry!.name;
  let found: Effect.Success<ReturnType<typeof keeper>> = [];
  const has = (name: string) =>
    found.some((n) => n.path === path && n.name === name);
  // The server that runs an entry holds `try`, and replaces it with `committed`
  // in one step. ClickHouse lists the nodes before it reads them, so a single
  // look at that moment can miss both.
  for (let look = 0; look < 2 && !has("committed"); look++) {
    found = yield* keeper([path, path + "/finished"]);
    if (has("try")) return { is: "running" } as const;
  }
  if (!has("committed")) {
    // A row policy could hide `committed` or `try`, but not from this number.
    const now = (yield* keeper([log])).find((e) => e.name === entry!.name);
    const whole =
      Number(now?.children) === found.filter((n) => n.path === path).length;
    // ClickHouse removes these nodes of an old entry before the entry itself, and
    // `committed` with them. So without them, it can have run.
    return {
      is: whole && has("active") && has("synced") ? "refused" : "removed",
    } as const;
  }
  return {
    is: "committed",
    finished: new Map(
      found
        .filter((n) => n.path !== path)
        .map((n) => [n.name, n.value.trim()] as const),
    ),
  } as const;
});

const member = Schema.Struct({
  shard: Schema.String,
  replica: Schema.String,
  address: Schema.String,
  active: Schema.Number,
  lag: Schema.Number,
});
// The replicas of a Replicated database, all of them up to date.
const replicasOf = Effect.fn("Cluster.replicas")(function* (
  database: string,
  path: string,
) {
  const db = yield* Database;
  for (let tries = 1; ; tries++) {
    const members = yield* rowsOf(member)(
      yield* db.rows(
        // A configured cluster can have the same name, but no such replicas.
        "SELECT database_shard_name AS shard, database_replica_name AS replica, concat(host_name,':',toString(port)) AS address, toUInt8(ifNull(is_active,0)) AS active, toUInt32(least(ifNull(replication_lag,1),1)) AS lag FROM system.clusters WHERE cluster={database:String} AND database_replica_name!='' ORDER BY shard, replica",
        { database },
      ),
    );
    const [total] = yield* rowsOf(
      Schema.Struct({ n: Schema.Number, root: Schema.String }),
    )(
      yield* db.rows(
        "SELECT zookeeper_path AS root, toUInt32(total_replicas) AS n FROM system.database_replicas WHERE database={database:String}",
        { database },
      ),
    );
    if (!total?.n || !total.root || total.n !== members.length)
      return yield* fault(
        path,
        `Clickbox cannot see all replicas of ${database}. Check that the server can reach Keeper, and that no row policy hides rows of system.clusters or system.database_replicas.`,
      );
    if (new Set(members.map((m) => m.shard)).size > 1)
      return yield* fault(
        path,
        `${database} has several shards. Clickbox supports replicated tables only in one shard.`,
      );
    const down = members.filter((m) => !m.active);
    if (down.length)
      return yield* fault(
        path,
        `Replica ${down.map((m) => m.replica).join(", ")} of ${database} is offline. Start it again. If it no longer exists, remove it with SYSTEM DROP DATABASE REPLICA. Then try again.`,
      );
    const behind = members.filter((m) => m.lag);
    if (!behind.length)
      return {
        names: members.map((m) => m.shard + "|" + m.replica),
        // The same from every server. Two environments differ if their hosts or
        // Keeper paths have different names.
        place: [total.root, ...members.map((m) => m.address)],
      };
    // Another statement can be on its way.
    if (tries === 20)
      return yield* fault(
        path,
        `Replica ${behind.map((m) => m.replica).join(", ")} of ${database} has not run all earlier statements yet. Try again later.`,
      );
    yield* Effect.sleep("250 millis");
  }
});

/** The database has the replicas and the history that replicated tables need. */
const inspect = Effect.fn("Cluster.inspect")(function* (
  path: string,
  plain: string | undefined,
  // Whether the command also uses the history of the backfills.
  jobs: boolean,
) {
  const db = yield* Database;
  const journal = yield* JournalName;
  const [home, name] = journal.split(".") as [string, string];
  const batches = backfillTable(journal).split(".")[1]!;
  const databases = yield* rowsOf(
    Schema.Struct({
      name: Schema.String,
      engine: Schema.String,
      target: Schema.Number,
    }),
  )(
    yield* db.rows(
      "SELECT name, engine, toUInt8(name=currentDatabase()) AS target FROM system.databases WHERE name IN (currentDatabase(),{home:String})",
      { home },
    ),
  );
  const target = databases.find((d) => d.target);
  if (target?.engine !== "Replicated" || (yield* isCloud) !== false)
    return yield* fault(
      path,
      `Clickbox deploys replicated tables only to a database with the Replicated engine, on servers that you run yourself. ${target ? `${target.name} uses the ${target.engine} engine${target.engine === "Replicated" ? ", but this server did not say that it is not ClickHouse Cloud" : ""}.` : "It cannot see the engine of this database."} ${guide}`,
    );
  const create = (database: string) =>
    `CREATE DATABASE ${database} ENGINE = Replicated('/clickhouse/databases/${database}', '{shard}', '{replica}')`;
  const own = databases.find((d) => d.name === home);
  const histories = yield* rowsOf(
    Schema.Struct({ name: Schema.String, engine: Schema.String }),
  )(
    yield* db.rows(
      `SELECT name, engine FROM system.tables WHERE database={home:String} AND name IN ({name:String}${jobs ? ",{batches:String}" : ""})`,
      { home, name, ...(jobs ? { batches } : {}) },
    ),
  );
  const tables = histories.filter((t) => t.name === name);
  if (!own)
    return yield* fault(
      path,
      `All replicas must share the migration history, and the database ${home} does not exist or is hidden from this account. Create it on every server, with the shard and replica names that ${target.name} uses: ${create(home)}. ${guide}`,
    );
  if (
    own.engine !== "Replicated" ||
    tables.some((t) => t.engine !== "ReplicatedMergeTree")
  )
    return yield* fault(
      path,
      `All replicas must share the migration history, and ${tables.length ? journal : `the database ${home}`} is not replicated. Clickbox never converts a journal. Create a database for a new one on every server, with the shard and replica names that ${target.name} uses: ${create(home + "_replicated")}. Then set journal to "${home}_replicated.${name}" in clickbox.config.ts. ${guide}`,
    );
  if (histories.some((t) => t.engine !== "ReplicatedMergeTree"))
    return yield* fault(
      path,
      `All replicas must share the history of the backfills, and ${home}.${batches} is not replicated, so each server has rows of its own. Clickbox never converts it. Make sure that no job is running, then run RENAME TABLE ${home}.${batches} TO ${home}.${batches}_old, and CREATE TABLE ${home}.${batches} AS ${home}.${batches}_old ENGINE = ReplicatedMergeTree ORDER BY (project, database_name, path, attempt). The new one knows none of the earlier jobs. https://clickbox.dev/docs/backfills#if-the-history-of-backfills-is-not-replicated says how to keep those that are verified.`,
    );
  const { names: members, place } = yield* replicasOf(target.name, path);
  if (members.length > 1 && plain !== undefined)
    return yield* fault(
      path,
      `${plain} has no replicated engine, and ${target.name} has ${members.length} replicas, so each would hold other rows. Give it an engine such as ReplicatedMergeTree. A materialized view needs TO with such a table. ${guide}`,
    );
  const keepers =
    home === target.name ? members : (yield* replicasOf(home, path)).names;
  // With another path in Keeper, a server would have a history of its own.
  const without = members.filter((m) => !keepers.includes(m));
  if (without.length)
    return yield* fault(
      path,
      `All replicas must share the migration history, but the database ${home} does not have replica ${without.map((m) => m.split("|").at(-1)).join(", ")} of ${target.name}. Create ${home} on every server with the same path in Keeper, and with the shard and replica names that ${target.name} uses. ${guide}`,
    );
  for (const history of histories) {
    const [state] = yield* rowsOf(
      Schema.Struct({
        total: Schema.Number,
        active: Schema.Number,
        broken: Schema.Number,
      }),
    )(
      yield* db.rows(
        "SELECT toUInt32(total_replicas) AS total, toUInt32(active_replicas) AS active, toUInt8(is_readonly OR is_session_expired) AS broken FROM system.replicas WHERE database={home:String} AND table={name:String}",
        { home, name: history.name },
      ),
    );
    if (
      !state ||
      state.broken ||
      state.active !== state.total ||
      state.total !== keepers.length
    )
      return yield* fault(
        path,
        `Not every replica of ${home}.${history.name} works. Check system.replicas on each server, then try again.`,
      );
  }
  return { target: members, journal: keepers, place };
});

/**
 * For seeds and batches. By default, ClickHouse writes nothing if a table recently got the same
 * rows. insert_deduplicate = 0 does not turn that off. An account could also ignore
 * an error in a view, or wait for a quorum.
 */
export const everyRow = {
  deduplicate_insert: "disable",
  materialized_views_ignore_errors: "0",
  insert_quorum: "0",
};
// Settings of the account could hide a replica that failed, or not wait at all.
const settings = {
  distributed_ddl_output_mode: "throw",
  // Not the default, because the query log leaves those out.
  distributed_ddl_task_timeout: "181",
  alter_sync: "1",
};
/** Whether a row of the query log shows that the statement waited for all replicas. */
export const waitedForAll = `Settings['distributed_ddl_task_timeout']='${settings.distributed_ddl_task_timeout}' AND Settings['distributed_ddl_output_mode'] IN ('','throw')`;
type Unread = InvalidMigration | DatabaseError | Schema.SchemaError;
type Outcome =
  // "missing" has no entry in the DDL log. "unclear" has one that proves nothing.
  | { readonly is: "done" | "refused" | "missing" | "unclear" }
  // It ran or can still run. Nothing may send it again.
  | {
      readonly is: "open";
      readonly reason: string;
      // What to do. Without it, look again later.
      readonly next?: string;
    };

/** What decides how the commands treat a project. */
export type Project = {
  readonly steps: MigrationSteps;
  readonly external: MigrationSteps;
  /** What `validateDeployment` found. Needed to check or apply views. */
  readonly views?: ReadonlyMap<string, ViewEdges> & {
    readonly rewrites?: ReadonlySet<string>;
  };
};
const stateOf = Effect.fn("Cluster.state")(function* (project: Project) {
  const { ever } = yield* replicatedState(project.external);
  return yield* replicatedState(project.steps, ever);
});
const sourceRow = Schema.Struct({
  name: Schema.String,
  engine: Schema.String,
  total: Schema.Number,
  members: Schema.Number,
});

/** Whether the servers share the history of this project. */
export const isShared = (project: Project) =>
  Effect.map(stateOf(project), (state) => state.ever);

const make = (
  state: Effect.Success<ReturnType<typeof stateOf>>,
  project: Project,
  jobs = false,
) => {
  let first: string | undefined;
  let { steps } = project;
  let { views } = project;
  // Also one that a later statement drops again.
  let temporary: string | undefined;
  /**
   * Call this before every write. Gives the number of servers that must confirm a
   * row of the history.
   */
  const check = Effect.fn("Cluster.check")(
    function* (path: string) {
      const found = yield* inspect(
        path,
        temporary ?? [...state.plain][0],
        jobs,
      );
      const now = JSON.stringify(found);
      if (first !== undefined && first !== now)
        return yield* fault(
          path,
          "The replicas changed during this run. Nothing more was sent. Check them, then run the command again.",
        );
      if (first === undefined) yield* (yield* Database).rows("SELECT 1");
      first = now;
      return found.journal.length;
    },
    (effect, path) =>
      Effect.catchIf(
        effect,
        (error): error is DatabaseError =>
          error._tag === "DatabaseError" && serverException(error),
        (error) =>
          fault(
            path,
            error.reason === "ACCESS_DENIED"
              ? "Clickbox cannot check the replicas. Grant SELECT on system.clusters, system.database_replicas and system.replicas."
              : `Clickbox cannot check the replicas. If the message names a setting, allow this account to change it. ${error.cause instanceof Error ? error.cause.message.slice(0, 300) : ""}`,
          ),
      ),
  );
  /**
   * A view runs only on the server that gets an insert, and reads the rows of
   * one server. So each table that it reads must have exactly the replicas of
   * the database. Only the source of a view without REFRESH can be plain: each
   * server then runs the view for its own rows. `now` has the present name of each
   * table that an earlier statement renames, and nothing for one that is not
   * there yet.
   */
  const checkSources = Effect.fn("Cluster.sources")(function* (
    step: Step,
    now: ReadonlyMap<string, string | undefined> = new Map(),
  ) {
    const edges = views?.get(step.path);
    // This changes only when the view runs.
    if (!edges || step.kind === "modifyRefresh") return;
    const tables = edges.sources.flatMap((name) => {
      const live = now.has(name) ? now.get(name) : name;
      return live === undefined ? [] : [{ name, live }];
    });
    if (!tables.length) return;
    const found = yield* rowsOf(sourceRow)(
      yield* (yield* Database).rows(
        `SELECT t.name AS name, t.engine AS engine, toUInt32(ifNull((SELECT any(total_replicas) FROM system.database_replicas WHERE database=currentDatabase()),0)) AS members, toUInt32(ifNull(r.total,0)) AS total FROM system.tables AS t LEFT JOIN (SELECT table, total_replicas AS total FROM system.replicas WHERE database=currentDatabase()) AS r ON r.table=t.name WHERE t.database=currentDatabase() AND t.name IN (${tables.map((t) => literal(t.live)).join(",")})`,
      ),
    );
    for (const { name, live } of tables) {
      const table = found.find((t) => t.name === live);
      if (!table?.members || (isReplicated(table.engine) && !table.total))
        return yield* fault(
          step.path,
          `Clickbox cannot see how many replicas ${name} has, which the view ${step.target} reads. Check that the table exists, and that no row policy hides rows of system.tables, system.replicas or system.database_replicas.`,
        );
      const { engine, total, members } = table;
      if (!isReplicated(engine)) {
        if (members > 1 && edges.stored.includes(name))
          return yield* fault(
            step.path,
            `View ${step.target} reads the stored rows of ${name}, which uses ${engine}. The database has ${members} replicas, so each holds other rows of it, and the view would use those of one server. Use a table with a replicated engine. ${guide}`,
          );
      } else if (total !== members)
        return yield* fault(
          step.path,
          `View ${step.target} reads ${name}, which has ${total} replicas, but the database has ${members}. ${total > members ? "A view runs only on the server that gets an insert, so it would miss the rows that arrive through a replica outside this database. Remove that replica, or use another table." : "So its servers do not share all rows. Use a table with the same path in Keeper on every server."} ${guide}`,
        );
    }
  });
  /**
   * The tables that get rows from an insert, also through the views that exist
   * before the statement with this path, or after all of them. `stored` has those
   * whose rows these views also read, such as the other side of a join. With `ever`,
   * views count that were dropped or replaced in the meantime.
   */
  const throughViews = (target: string, path?: string, ever = false) => {
    const active = new Map<string, ViewEdges>();
    for (const s of steps) {
      if (s.path === path) break;
      const edges = views?.get(s.path);
      if (s.kind === "dropView") active.delete(s.target);
      else if (edges) active.set(ever ? s.path : s.target, edges);
    }
    const filled = new Set([target]);
    const stored = new Set<string>();
    for (const table of filled)
      for (const edges of active.values())
        if (edges.source === table && !edges.refresh) {
          filled.add(edges.destination);
          for (const name of edges.stored) stored.add(name);
        }
    return { filled: [...filled], stored: [...stored] };
  };
  const filled = (step: Sent) => throughViews(step.target, step.path).filled;
  /** An account can be forbidden to change a setting. */
  const checkInserts = Effect.fn("Cluster.checkInserts")(function* (
    path: string,
  ) {
    yield* (yield* Database).withSettings!(everyRow)
      .rows("SELECT 1")
      .pipe(
        Effect.mapError((error) =>
          fault(
            path,
            `Clickbox sends INSERT with ${Object.entries(everyRow)
              .map(([name, value]) => `${name} = '${value}'`)
              .join(
                ", ",
              )}, so that ClickHouse writes all rows or returns an error. It could not check that this account can change these settings. ${error.cause instanceof Error ? error.cause.message.slice(0, 300) : ""}`,
          ),
        ),
      );
  });
  const checkAll = Effect.fnUntraced(function* (pending: MigrationSteps) {
    const now = new Map<string, string | undefined>();
    if (pending.some((step) => step.kind === "insert"))
      yield* checkInserts(pending[0]!.path);
    for (const step of pending) {
      yield* checkSources(step, now);
      const { target } = step;
      if (step.kind === "renameTable")
        now.set(step.to, now.has(target) ? now.get(target) : target);
      if (/^(create|dropTable|renameTable)$/.test(step.kind))
        now.set(target, undefined);
    }
  });
  const proof = (step: Pick<SingleStep, "kind" | "path">) =>
    proofOf(step, views?.rewrites);
  /** For a command that makes statements of its own. `steps` also has those. */
  const extend = Effect.fn("Cluster.extend")(function* (
    all: MigrationSteps,
    known: Project["views"],
  ) {
    state = yield* replicatedState(all, true);
    steps = all;
    views = known;
  });
  /** Warns about views, also those that exist, and says what would stop. */
  const advise = Effect.fn("Cluster.advise")(function* (
    steps: MigrationSteps,
    pending: MigrationSteps,
    command = "migrate apply",
  ) {
    const applied = steps.slice(0, steps.length - pending.length);
    // Also one that a pending statement drops or changes: its table can already
    // lack rows.
    const existing = new Map<string, Step>();
    for (const step of applied) {
      if (step.kind === "dropView") existing.delete(step.target);
      else if (views?.has(step.path) && step.kind !== "modifyRefresh")
        existing.set(step.target, step);
    }
    const warn = (prefix: string) =>
      Effect.catch((error: Unread) =>
        Console.error(
          `Clickbox: ${prefix}${"reason" in error && error.reason ? error.reason : "Could not check the replicas of the tables that views read."}`,
        ),
      );
    for (const step of existing.values())
      yield* checkSources(step).pipe(warn(""));
    yield* checkAll(pending).pipe(warn(command + " would stop. "));
  });
  /** Whether these statements would make a table that each server has alone. */
  const checkPlain = Effect.fn("Cluster.checkPlain")(function* (
    pending: MigrationSteps,
  ) {
    temporary = undefined;
    for (const step of pending) {
      const alone = state.besides.get(step.path);
      temporary ??=
        state.local.get(step.path) ??
        // A view of these migrations can write to one.
        (alone && filled(step).find((name) => alone.has(name)));
    }
    yield* check(pending[0]!.path);
  });
  /** What to check before the first statement. */
  const start = Effect.fn("Cluster.start")(function* (pending: MigrationSteps) {
    jobs ||= pending.some((step) => step.requires);
    yield* checkPlain(pending);
    yield* checkAll(pending);
  });
  /** Why Clickbox would not send these statements. */
  const obstacle = Effect.fn("Cluster.obstacle")(function* (
    pending: MigrationSteps,
  ) {
    // Only a replicated table has mutations in Keeper.
    const other = singleSteps(pending).find(
      (s) =>
        !proofs[s.kind] ||
        (s.kind === "insert" && s.copy) ||
        (proofs[s.kind] === "command" && !state.alters.has(s.path)),
    );
    if (other)
      return {
        path: other.path,
        reason:
          proofs[other.kind] === "command"
            ? `Clickbox cannot run MATERIALIZE or CLEAR PROJECTION for ${other.target}, because the project has replicated tables and this is not one of them. Leave it out of the migration. ${guide}`
            : `Clickbox cannot run ${other.kind === "insert" ? "the copy of a rebuild" : "EXCHANGE TABLES"} yet in a project that has replicated tables, also not for other tables such as ${other.target}. Leave it out of the migration. ${guide}`,
      };
    const step = pending.find(
      (s) => state.alters.has(s.path) || s.kind === "insert" || s.requires,
    );
    if (!step || (yield* (yield* Database).granted!(keeperGrant)))
      return undefined;
    return {
      path: step.path,
      reason: `${step.requires ? `This waits for backfill ${step.requires}, and only Keeper shows when every replica has its rows.` : step.kind === "insert" ? `This inserts rows into ${step.target}, and only Keeper shows when every replica has them.` : `This changes the replicated table ${step.target}, and only Keeper shows when every replica has the change.`} Run GRANT ${keeperGrant} TO the account that applies migrations. It can then read everything that ClickHouse keeps in Keeper. ${guide}`,
    };
  });

  /**
   * What each replica still lacks of the changes to this table. Both numbers of
   * the table only grow, and the changes run in one order. So read them after the
   * change is done somewhere: a replica that has reached them has it, whatever
   * else somebody changes at the same time.
   */
  const lacking = Effect.fn("Cluster.lacking")(function* (
    table: string,
    own?: { readonly since: number; readonly step: Sent },
  ) {
    const [found] = yield* rowsOf(
      Schema.Struct({ root: Schema.String, members: Schema.Number }),
    )(
      yield* (yield* Database).rows(
        "SELECT zookeeper_path AS root, (SELECT toUInt32(total_replicas) FROM system.database_replicas WHERE database=currentDatabase()) AS members FROM system.replicas WHERE database=currentDatabase() AND table={table:String}",
        { table },
      ),
    );
    if (!found) return yield* fault(table, "Cannot find this table in Keeper.");
    const { root, members } = found;
    let all: Effect.Success<ReturnType<typeof keeper>> = [];
    const top = (name: string) =>
      all.find((n) => n.path === root && n.name === name);
    // A row policy could hide some, but not from this number. It can also change
    // between the two reads.
    // A type change that rewrites values always gives the table a new version. A
    // server that has just come back to Keeper could still show the old one.
    const old = () =>
      !!own &&
      partsOf(own.step).some(
        (s) => s.kind === "modifyColumn" && views?.rewrites?.has(s.path),
      ) &&
      !(Number(top("metadata")?.version) > own.since);
    const whole = () =>
      Number(top("mutations")?.children) ===
      all.filter((n) => n.path !== root).length;
    for (let look = 0; look < 5 && (!whole() || old()); look++) {
      if (look) yield* Effect.sleep("100 millis");
      all = yield* keeper([root, root + "/mutations"]);
    }
    const metadata = top("metadata");
    if (!metadata || !whole())
      return yield* fault(
        table,
        `This account cannot see everything that Keeper has for ${table}. Check that no row policy hides rows of system.zookeeper.`,
      );
    const version = Number(metadata.version);
    const known = all.filter((n) => n.path !== root);
    const by = (n: { readonly value: string }) =>
      Number(/\nalter version: (-?\d+)(?:\n|$)/.exec(n.value)?.[1]);
    const commanded = !!own && isCommand(own.step);
    const same = commanded ? yield* sameCommand(own.step, known) : [];
    const needed = !own
      ? known
      : commanded
        ? same.filter((n) => Number(n.name) > own.since)
        : known.filter((n) => by(n) > own.since && by(n) <= version);
    const mutation = needed.reduce(
      (last, n) => (n.name > last ? n.name : last),
      "",
    );
    // Later mutations prove nothing about one that is gone.
    let gone = false;
    let late: readonly string[] = [];
    if (commanded) gone = !needed.length;
    else if (own) {
      const entries = yield* rowsOf(
        Schema.Struct({ altered: Schema.String, mutates: Schema.String }),
      )(
        yield* (yield* Database).rows(
          `SELECT extract(value,'\\nalter\\nalter_version\\n(\\d+)\\n') AS altered, extract(value,'\\nalter\\nalter_version\\n\\d+\\nhave_mutation\\n(\\d+)\\n') AS mutates FROM system.zookeeper WHERE path=${literal(root + "/log")} AND altered!=''`,
        ),
      );
      const found = partsOf(own.step).map(proof);
      const quiet =
        found.length > 0 && found.every((p) => p === "log" || p === "table");
      for (let v = own.since + 1; v <= version; v++) {
        if (needed.some((n) => by(n) === v)) continue;
        const entry = entries.find((e) => e.altered === String(v));
        if (entry ? entry.mutates !== "0" : !quiet) gone = true;
      }
    }
    const left = Effect.gen(function* () {
      const nodes = yield* keeper([root, root + "/replicas"]);
      const paths = nodes
        .filter((n) => n.path !== root)
        .map((n) => root + "/replicas/" + n.name);
      // As above, a row policy cannot hide any from this number.
      const total = nodes.find((n) => n.path === root && n.name === "replicas");
      const values = yield* keeper(paths);
      const pointer = (path: string) =>
        values.find((n) => n.path === path && n.name === "mutation_pointer")
          ?.value ?? "";
      if (gone) {
        // The ones that others are ahead of. Without any, nothing shows it.
        const last = paths.map(pointer).toSorted().at(-1) ?? "";
        late = paths
          .filter((path) => pointer(path) < last)
          .map((path) => path.slice(path.lastIndexOf("/") + 1));
        return [];
      }
      const changing = (path: string) =>
        `${path.slice(path.lastIndexOf("/") + 1)} is still changing the stored parts of ${table}`;
      const missing = paths.flatMap((path) => {
        const value = (name: string) =>
          values.find((n) => n.path === path && n.name === name)?.value;
        const own = Number(value("metadata_version") || NaN);
        const replica = path.slice(path.lastIndexOf("/") + 1);
        return old() || !(own >= version)
          ? [`${replica} still has an older definition of ${table}`]
          : pointer(path) < mutation
            ? [changing(path)]
            : [];
      });
      if (Number(total?.children) !== paths.length)
        missing.push(
          `list of ${table} in Keeper is hidden from this account or changing`,
        );
      if (paths.length < members)
        missing.push(`not every replica has ${table}`);
      if (own && needed.length) {
        // After the pointers. So if they are all still there, nobody had stopped
        // one of them before a replica reached it.
        const now = yield* keeper([root + "/mutations"]);
        gone = needed.some((n) => !now.some((m) => m.name === n.name));
        if (gone) {
          late = paths
            .filter((path) => pointer(path) < mutation)
            .map((path) => path.slice(path.lastIndexOf("/") + 1));
          return [];
        }
        // Another one can be new since then, and every replica needs all of them.
        if (commanded) {
          const same = yield* sameCommand(own.step, now);
          for (const path of paths)
            if (
              pointer(path) >= mutation &&
              same.some((n) => n.name > pointer(path))
            )
              missing.push(changing(path));
        }
      }
      return missing;
    });
    // Both numbers only grow, so with the same ones nothing has changed.
    return {
      left,
      // Of a "command" that has no mutation yet, or none any more.
      none: commanded && !needed.length,
      gone: () => gone && { late },
      mark: [root, version, mutation],
    };
  });
  /**
   * Goes into the attempt of an ALTER before it is sent: the version of the
   * table. The statement gives it a later one, and its mutation has the same. For
   * a "command", it is the number of the last mutation, or m-1.
   */
  const versionBefore = Effect.fn("Cluster.version")(function* (step: Sent) {
    if (!state.alters.has(step.path)) return undefined;
    const { mark } = yield* lacking(step.target);
    return isCommand(step) ? "m" + Number(mark[2] || -1) : "v" + mark[1];
  });
  const sinceOf = (step: Sent, attempt: string) => {
    const wanted = isCommand(step) ? /^m(-?\d+)$/ : /^v(\d+)$/;
    const [found] = attempt.split(":").flatMap((part) => {
      const number = wanted.exec(part)?.[1];
      return number === undefined ? [] : [Number(number)];
    });
    return found;
  };

  /**
   * For a command that records what this server shows. A server can be behind with
   * an ALTER although it has run the whole DDL log, and then shows old columns. So
   * every replica must have the last change of these tables. This gives the same
   * check for after the read: it fails if anything has changed since. Settings
   * and comments do not move the numbers of a table, but every statement moves the
   * end of the DDL log.
   */
  const hold = Effect.fn("Cluster.hold")(function* (path: string) {
    // Not one that a migration dropped or renamed. Its name can belong to a table
    // of somebody else now.
    const names = [...state.tables.keys(), ...state.plain];
    const db = yield* Database;
    const look = Effect.gen(function* () {
      // First, so that what somebody runs from now on moves it.
      const end = yield* position;
      if (!end)
        return yield* fault(
          path,
          "Clickbox cannot read the end of the DDL log. Check that this server can reach Keeper.",
        );
      yield* check(path);
      const tables = names.length
        ? yield* rowsOf(Schema.Struct({ name: Schema.String }))(
            yield* db.rows(
              `SELECT name FROM system.tables WHERE database=currentDatabase() AND engine LIKE 'Replicated%MergeTree' AND name IN (${names.map(literal).join(",")}) ORDER BY name`,
            ),
          )
        : [];
      if (tables.length && !(yield* db.granted!(keeperGrant)))
        return yield* fault(
          path,
          `Only Keeper shows whether this server has the current definition of ${tables[0]!.name}. Run GRANT ${keeperGrant} TO the account that applies migrations. It can then read everything that ClickHouse keeps in Keeper. ${guide}`,
        );
      const marks = [];
      for (const { name } of tables) {
        const { left, mark } = yield* lacking(name);
        const behind = yield* left;
        if (behind.length)
          return yield* fault(
            path,
            `Not every replica has the current definition of ${name}, so this server could show an old one. Replica ${behind.join(", and ")}. Check system.replication_queue and system.mutations there, then try again.`,
          );
        marks.push(mark);
      }
      // Behind a load balancer, another server can answer.
      const log = (JSON.parse(end) as { position: string }).position;
      return JSON.stringify([log, marks]);
    });
    const before = yield* look;
    return Effect.flatMap(look, (now) =>
      now === before
        ? Effect.void
        : fault(
            path,
            "Somebody changed this database while Clickbox read it. Try again.",
          ),
    );
  });

  /** Waits until nothing is left. Says what is, once the time is up. */
  const wait = Effect.fn("Cluster.wait")(function* <E, R>(
    left: Effect.Effect<readonly string[], E, R>,
    until: number,
    before = "",
  ) {
    let told = false;
    const start = Date.now();
    for (;;) {
      const found = yield* left;
      if (!found.length) return undefined;
      if (Date.now() >= until) return found.join(", and ");
      if (!told && Date.now() - start > 5000) {
        told = true;
        yield* Console.error(
          `Clickbox: ${before}Waiting for all replicas. Replica ${found.join(", and ")}.`,
        );
      }
      yield* Effect.sleep("250 millis");
    }
  });
  const open = (reason: string, next?: string): Outcome => ({
    is: "open",
    reason,
    ...(next ? { next } : {}),
  });

  /**
   * Whether all replicas have what this ALTER changed. Without an attempt, whether
   * they have all earlier changes of its table.
   */
  const arrived = Effect.fn("Cluster.arrived")(function* (
    step: Sent,
    until: number,
    attempt?: string,
  ): Effect.fn.Return<Outcome, Unread, Database> {
    if (!state.alters.has(step.path)) return { is: "done" };
    const since = attempt === undefined ? undefined : sinceOf(step, attempt);
    if (attempt !== undefined && since === undefined)
      return open(
        `An older version of Clickbox started this attempt and did not record which version ${step.target} had, so nothing shows whether every replica has finished the change.`,
        unnamed,
      );
    const found = yield* lacking(
      step.target,
      since === undefined ? undefined : { since, step },
    );
    const left = yield* wait(found.left, until);
    const gone = found.gone();
    if (gone && isCommand(step))
      return open(
        `ClickHouse accepted this statement, but Keeper has no mutation of it any more. Somebody can have stopped it with KILL MUTATION, and then a replica can have only a part of the change.`,
        ` No later statement was sent. ${byHand} says how to finish it.`,
      );
    if (gone)
      return open(
        `ClickHouse accepted this statement, but Keeper no longer has the mutation that changes the stored parts of ${step.target}. Somebody can have stopped it with KILL MUTATION, and then a replica can still have the old parts.` +
          (gone.late.length
            ? ` Look at ${gone.late.join(", ")} first, because other replicas are ahead of it.`
            : ""),
        ` Do not send the statement again. No later statement was sent. ${repair} says what to check on each replica.`,
      );
    return left === undefined
      ? { is: "done" }
      : open(
          `ClickHouse accepted this statement, but not every replica has the change. Replica ${left}. Check its log, system.replication_queue and system.mutations there.`,
        );
  });

  /**
   * Whether every replica has all rows that these tables had when a row was added
   * to a history. Each part
   * is an entry in the log of its table. A replica copies the entries into its own
   * queue, together with its place in the log, and removes one once it has the part.
   * So wait until each replica is past the present end of the log, and then for the
   * parts that it has in its queue at that moment. Later inserts do not matter.
   *
   * The end counts only from a server that sees that row in Keeper, because one
   * with a new session can show an older state. So the row must be newer than the
   * inserts that matter: write it only once ClickHouse confirmed them, by its answer
   * or in the query log.
   *
   * With `changes`, every replica must also have the definition that the table had
   * then, and have finished its mutations.
   */
  const complete = Effect.fn("Cluster.complete")(function* (
    names: readonly string[],
    {
      journal,
      attempt,
      phase,
      changes = false,
    }: {
      readonly journal: string;
      readonly attempt: string;
      readonly phase:
        | "confirmed"
        | "succeeded"
        | "accepted"
        | "verified"
        | "failed";
      readonly changes?: boolean;
    },
    until: number,
    // What the reason why this stops is about.
    before: string,
    notice = "",
  ): Effect.fn.Return<Outcome, Unread, Database> {
    const db = yield* Database;
    const [home, history] = [
      journal.split(".")[0]!,
      journal.split(".").at(-1)!,
    ];
    const tables = yield* rowsOf(
      Schema.Struct({
        name: Schema.String,
        engine: Schema.String,
        root: Schema.String,
        record: Schema.String,
        members: Schema.Number,
      }),
    )(
      yield* db.rows(
        `SELECT t.name AS name, t.engine AS engine, ifNull(r.root,'') AS root, ifNull((SELECT any(zookeeper_path) FROM system.replicas WHERE database={home:String} AND table={history:String}),'') AS record, toUInt32(ifNull((SELECT any(total_replicas) FROM system.database_replicas WHERE database=currentDatabase()),0)) AS members FROM system.tables AS t LEFT JOIN (SELECT table, zookeeper_path AS root FROM system.replicas WHERE database=currentDatabase()) AS r ON r.table=t.name WHERE t.database=currentDatabase() AND t.name IN (${names.map(literal).join(",")})`,
        { home, history },
      ),
    );
    const roots = new Map<string, string>();
    for (const name of names) {
      const table = tables.find((t) => t.name === name);
      if (!table?.members || (isReplicated(table.engine) && !table.root))
        return open(
          `${before}Clickbox cannot see the replicas of ${name}. Check system.replicas on the server.`,
        );
      if (isReplicated(table.engine)) roots.set(table.root, name);
      else if (table.members > 1 && table.engine === "View")
        return open(
          `${before}${name} is a view, and Clickbox can only check tables. Read its tables directly.`,
        );
      else if (table.members > 1)
        return open(
          `${before}${name} uses ${table.engine}, so only one server has the rows.`,
        );
    }
    if (!roots.size) return { is: "done" };
    const { members, record } = tables[0]!;
    if (!record)
      return open(`${before}Clickbox cannot find the history in Keeper.`);
    const replicas = (all: readonly string[]) =>
      Effect.map(
        keeper(all.flatMap((root) => [root, root + "/replicas"])),
        (tops) =>
          all.map((root) => {
            const found = tops.filter((n) => n.path === root + "/replicas");
            const total = tops.find(
              (n) => n.path === root && n.name === "replicas",
            );
            return {
              root,
              paths: found.map((n) => n.path + "/" + n.name),
              // As above, a row policy cannot hide any from this number.
              whole: Number(total?.children) === found.length,
            };
          }),
      );
    // The parts of the history with this row, and how many of them Keeper shows.
    const shows = (paths: readonly string[]) =>
      `WITH (SELECT groupUniqArray(_part) FROM ${journal} WHERE attempt={attempt:String} AND phase={phase:String}) AS mine, (SELECT uniqExact(name) FROM system.zookeeper WHERE path IN (${paths.map((path) => literal(path + "/parts")).join(",")}) AND has(mine, name)) AS shown`;
    // The last entry of each log. ClickHouse can remove an entry once every replica
    // has copied it to its queue. So if a log is empty, the replica that is the
    // furthest shows where it ended.
    const ends = Effect.gen(function* () {
      const [at, ...tables] = yield* replicas([record, ...roots.keys()]);
      if (!at?.paths.length) return undefined;
      const each = tables.flatMap(({ paths }) => paths);
      if (!each.length) return undefined;
      // ClickHouse runs the parts in parentheses first. Each one uses the one
      // before, so they run in this order: the row of the history, the same row in
      // Keeper, the size of the logs, the places of the replicas, and then the logs.
      const [seen] = yield* rowsOf(
        Schema.Struct({
          parts: Schema.Number,
          known: Schema.Number,
          tops: Schema.Array(Listed),
          places: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
          logs: Schema.Array(
            Schema.Tuple([Schema.String, Schema.String, Schema.String]),
          ),
        }),
      )(
        yield* db.rows(
          `${shows(at.paths)}, (SELECT groupArray((path, toString(numChildren), toString(pzxid))) FROM system.zookeeper WHERE shown=length(mine) AND name='log' AND path IN (${[...roots.keys()].map(literal).join(",")})) AS tops, (SELECT groupArray((path, value)) FROM system.zookeeper WHERE notEmpty(tops) AND name='log_pointer' AND path IN (${each.map(literal).join(",")})) AS places SELECT toUInt32(length(mine)) AS parts, toUInt32(shown) AS known, tops, places, groupArray((path, name, toString(czxid))) AS logs FROM system.zookeeper WHERE path IN (${[...roots.keys()].map((root) => literal(root + "/log")).join(",")})`,
          { attempt, phase },
        ),
      );
      if (!seen?.parts || seen.known !== seen.parts) return undefined;
      const last = new Map<string, number>();
      for (const { root, paths, whole } of tables) {
        const entries = listed(
          seen.tops.find(([path]) => path === root),
          seen.logs.filter(([path]) => path === root + "/log"),
        );
        if (!entries) return undefined;
        // The numbers of the entries that the replicas read next.
        const next = paths.map((path) =>
          Number(seen.places.find(([at]) => at === path)?.[1] || NaN),
        );
        const end = entries.length
          ? Math.max(
              ...entries.map(([, name]) => Number(name.replace("log-", ""))),
            )
          : whole && paths.length >= members
            ? Math.max(...next) - 1
            : NaN;
        if (Number.isNaN(end)) return undefined;
        last.set(root, end);
      }
      return last;
    });
    // The version of each table, and its last mutation. Both only grow.
    const defined = Effect.gen(function* () {
      const [at] = yield* replicas([record]);
      const tops = [...roots.keys()];
      const [seen] = yield* rowsOf(
        Schema.Struct({
          parts: Schema.Number,
          known: Schema.Number,
          versions: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
          tops: Schema.Array(Listed),
          mutations: Schema.Array(
            Schema.Tuple([Schema.String, Schema.String, Schema.String]),
          ),
        }),
      )(
        yield* db.rows(
          `${shows(at!.paths)}, (SELECT groupArray((path, toString(version))) FROM system.zookeeper WHERE shown=length(mine) AND name='metadata' AND path IN (${tops.map(literal).join(",")})) AS versions, (SELECT groupArray((path, toString(numChildren), toString(pzxid))) FROM system.zookeeper WHERE notEmpty(versions) AND name='mutations' AND path IN (${tops.map(literal).join(",")})) AS tops SELECT toUInt32(length(mine)) AS parts, toUInt32(shown) AS known, versions, tops, groupArray((path, name, toString(czxid))) AS mutations FROM system.zookeeper WHERE path IN (${tops.map((root) => literal(root + "/mutations")).join(",")})`,
          { attempt, phase },
        ),
      );
      if (!seen?.parts || seen.known !== seen.parts) return undefined;
      const found = new Map<string, { version: number; mutation: string }>();
      for (const root of tops) {
        const version = seen.versions.find(([path]) => path === root)?.[1];
        const known = listed(
          seen.tops.find(([path]) => path === root),
          seen.mutations.filter(([path]) => path === root + "/mutations"),
        );
        if (version === undefined || !known) return undefined;
        const mutation =
          known
            .map(([, name]) => name)
            .toSorted()
            .at(-1) ?? "";
        found.set(root, { version: Number(version), mutation });
      }
      return found;
    });
    // Another insert or a merge can come between two reads.
    const settled = Effect.fnUntraced(function* <T, E, R>(
      read: Effect.Effect<T | undefined, E, R>,
    ) {
      let found = yield* read;
      for (let tries = 1; found === undefined && tries < 20; tries++) {
        yield* Effect.sleep("250 millis");
        found = yield* read;
      }
      return found;
    });
    const end = yield* settled(ends);
    const last = changes && end ? yield* settled(defined) : undefined;
    if (!end || (changes && !last))
      return open(
        `${before}this server does not show ${changes ? "the last row of the history" : "it"} in Keeper, so Clickbox cannot tell which replicas have the rows.`,
      );
    // An entry with one of these types brings rows. DROP PARTITION, OPTIMIZE with
    // DEDUPLICATE or CLEANUP and others take some away. So with `changes`, only a
    // plain merge does not count, whose text has nothing after these lines, and a
    // mutation, which has its own proof.
    const fetches = changes
      ? "NOT match(value, '\\nmutate\\n|\\nmerge\\n[^:]*\\ndeduplicate: 0\\n(part_type: \\w+\\n)?$')"
      : "match(value, '\\n(get|attach)\\n')";
    // What each replica still had to fetch when it was past the end of the log.
    // The names in a queue are new after the replica copied another one, so this also
    // keeps the last change of its `is_lost`.
    const waits = new Map<
      string,
      { readonly lost: string; readonly names: readonly string[] }
    >();
    const look = Effect.gen(function* () {
      const found = yield* replicas([...roots.keys()]);
      const missing = found.flatMap(({ root, paths, whole }) =>
        !whole
          ? [
              `list of ${roots.get(root)} in Keeper is hidden from this account or changing`,
            ]
          : paths.length < members
            ? [`not every replica has ${roots.get(root)}`]
            : [],
      );
      if (missing.length) return missing;
      const paths = found.flatMap(({ paths }) => paths);
      // One query, because behind a load balancer another server could answer the
      // next one. The places go first, so an entry that is not in the queue any
      // more was in the place. Then the size of the queues, the queues, and again
      // whether a replica was lost in the meantime.
      const [seen] = yield* rowsOf(
        Schema.Struct({
          places: Schema.Array(
            Schema.Tuple([
              Schema.String,
              Schema.String,
              Schema.String,
              Schema.String,
            ]),
          ),
          after: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
          tops: Schema.Array(Listed),
          queue: Schema.Array(
            Schema.Tuple([
              Schema.String,
              Schema.String,
              Schema.String,
              Schema.Number,
            ]),
          ),
        }),
      )(
        yield* db.rows(
          `WITH (SELECT groupArray((path, name, value, toString(mzxid))) FROM system.zookeeper WHERE path IN (${paths.map(literal).join(",")}) AND name IN ('log_pointer','is_lost')) AS places, (SELECT groupArray((path, toString(numChildren), toString(pzxid))) FROM system.zookeeper WHERE notEmpty(places) AND path IN (${paths.map(literal).join(",")}) AND name='queue') AS tops, (SELECT groupArray((path, name, toString(czxid), ${fetches})) FROM system.zookeeper WHERE notEmpty(tops) AND path IN (${paths.map((path) => literal(path + "/queue")).join(",")})) AS queue SELECT places, tops, queue, groupArray((path, toString(mzxid))) AS after FROM system.zookeeper WHERE path IN (${paths.map(literal).join(",")}) AND name='is_lost'`,
        ),
      );
      const values = last ? yield* keeper(paths) : [];
      const value = (path: string, name: string) =>
        values.find((n) => n.path === path && n.name === name)?.value ?? "";
      const place = (path: string, name: string) =>
        seen?.places.find((n) => n[0] === path && n[1] === name);
      // The number of the entry that a replica reads next.
      const next = (path: string) =>
        Number(place(path, "log_pointer")?.[2] || NaN);
      return found.flatMap(({ root, paths }) =>
        paths.flatMap((path) => {
          const late = [
            `${path.slice(path.lastIndexOf("/") + 1)} does not have all rows of ${roots.get(root)} yet`,
          ];
          if (!(next(path) > end.get(root)!)) return late;
          // One that was away for too long copies the queue of another replica, but
          // moves its place in the log before that.
          const [, , lost, changed] = place(path, "is_lost") ?? [];
          if (
            lost !== "0" ||
            !changed ||
            seen!.after.find(([at]) => at === path)?.[1] !== changed
          )
            return late;
          // Or it has just finished one.
          const queue = listed(
            seen!.tops.find(([at]) => at === path),
            seen!.queue.filter(([at]) => at === path + "/queue"),
          );
          if (!queue) return late;
          const fetches = queue.flatMap(([, name, , is]) => (is ? [name] : []));
          const known = waits.get(path);
          const names = known?.lost === changed ? known.names : fetches;
          waits.set(path, { lost: changed, names });
          if (names.some((name) => fetches.includes(name))) return late;
          const own = last?.get(root);
          if (!own) return [];
          const replica = path.slice(path.lastIndexOf("/") + 1);
          return !(
            Number(value(path, "metadata_version") || NaN) >= own.version
          )
            ? [`${replica} still has an older definition of ${roots.get(root)}`]
            : value(path, "mutation_pointer") < own.mutation
              ? [
                  `${replica} has not finished a mutation of ${roots.get(root)}, such as ALTER TABLE … DELETE`,
                ]
              : [];
        }),
      );
    });
    const left = yield* wait(look, until, notice);
    return left === undefined
      ? { is: "done" }
      : open(
          `${before}not every replica has the rows. Replica ${left}. Check its log${changes ? "," : " and"} system.replication_queue${changes ? " and system.mutations" : ""} there.`,
        );
  });
  /**
   * Waits until every replica has all rows that these tables have now, before a
   * statement that needs them. Only a new row of the history can show that. So this
   * records a start and at once that nothing was sent, which leaves no attempt open.
   */
  const ready = Effect.fn("Cluster.ready")(function* (
    step: Pick<Step, "path" | "digest">,
    names: readonly string[],
    before: string,
  ) {
    const journal = yield* MigrationJournal;
    const row = {
      path: step.path,
      digest: step.digest,
      attempt: neverSent + crypto.randomUUID(),
    };
    yield* check(step.path);
    yield* journal.prepare;
    for (const phase of ["started", "failed"] as const)
      yield* journal
        .append({ ...row, phase })
        .pipe(
          Effect.mapError((error) =>
            fault(
              step.path,
              `${before}Clickbox could not confirm a row of the history. ${error.message} Nothing was sent. Make sure that all replicas are online. If migrate status then shows an unfinished attempt, run migrate resolve ${row.attempt}. Then run migrate apply again.`,
            ),
          ),
        );
    const result = yield* complete(
      names,
      {
        journal: yield* JournalName,
        attempt: row.attempt,
        phase: "failed",
        changes: true,
      },
      Date.now() + (yield* ReplicaWait),
      before,
    );
    if (result.is === "open")
      return yield* fault(
        step.path,
        result.reason + " Then run migrate apply again.",
      );
  });
  /** The same for a seed that has ended well. */
  const landed = Effect.fnUntraced(function* (
    step: Sent,
    attempt: string,
    until: number,
  ) {
    return yield* complete(
      filled(step),
      { journal: yield* JournalName, attempt, phase: "confirmed" },
      until,
      accepted + " But ",
      accepted + " ",
    );
  });

  /**
   * Whether an attempt can be recorded because a person says that every replica is
   * repaired. This checks everything else, and says what does not hold.
   */
  const repaired = Effect.fn("Cluster.repaired")(function* (
    step: Step,
    attempt: string,
  ) {
    const refuse = (reason: string) =>
      fault(
        step.path,
        `--repaired does not fit this attempt. ${reason} No history was recorded.`,
      );
    if (isCommand(step))
      return yield* refuse(
        `MATERIALIZE and CLEAR PROJECTION can run twice, and then Clickbox can prove them. ${byHand} says how.`,
      );
    const found = partsOf(step).map(proof);
    if (
      !state.alters.has(step.path) ||
      found.some((p) => !p) ||
      !found.includes("mutation")
    )
      return yield* refuse(
        "It is only for a change of a replicated table that also changes the stored parts, such as DROP COLUMN.",
      );
    const since = sinceOf(step, attempt);
    if (since === undefined)
      return yield* refuse(
        "An older version of Clickbox started it and did not record which version the table had.",
      );
    // Without an entry, the new definition has to show that it ran.
    const entry = yield* inLog(step, attempt);
    if (entry.is === "running")
      return yield* refuse("ClickHouse can still run this statement.");
    if (entry.is === "refused")
      return yield* refuse("ClickHouse did not run this statement.");
    if (entry.is === "committed") {
      const members = replicas() || [];
      const failed = members.filter((name) => entry.finished.get(name) !== "0");
      if (!members.length || failed.length)
        return yield* refuse(
          `The DDL log does not show that every replica ran the statement. Look at ${failed.map((name) => name.split("|").at(-1)).join(", ") || "the replicas"}.`,
        );
    }
    const behind = yield* (yield* lacking(step.target)).left;
    if (behind.length)
      return yield* refuse(`Replica ${behind.join(", and ")}.`);
    const own = yield* lacking(step.target, { since, step });
    yield* own.left;
    if (!own.gone())
      return yield* refuse(
        "Keeper still shows what happened to its mutation, so run migrate resolve without --repaired.",
      );
  });

  /**
   * What became of a statement. A good answer means that every replica has run its
   * DDL log entry. For an ALTER, a replica can do that before it has the change.
   */
  const follow = Effect.fn("Cluster.follow")(function* (
    step: Sent,
    attempt: string,
    answered: boolean,
    limit: number,
  ): Effect.fn.Return<Outcome, Unread, Database> {
    const until = Date.now() + limit;
    if (answered) return yield* arrived(step, until, attempt);
    // Whether every replica ran an entry says nothing about these, but the first
    // server must not run it later.
    if (isCommand(step) && state.alters.has(step.path)) {
      const since = sinceOf(step, attempt);
      for (;;) {
        const entry = yield* inLog(step, attempt);
        if (entry.is !== "running") {
          const none =
            since !== undefined &&
            (yield* lacking(step.target, { since, step })).none;
          if (none && entry.is !== "committed")
            return { is: entry.is === "refused" ? "refused" : "missing" };
          return yield* arrived(step, until, attempt);
        }
        if (Date.now() >= until)
          return open(
            "ClickHouse has this statement in its DDL log, and the server that received it can still run it.",
          );
        yield* Effect.sleep("500 millis");
      }
    }
    for (;;) {
      const entry = yield* inLog(step, attempt);
      if (entry.is === "refused") return { is: "refused" };
      if (entry.is === "missing") return { is: "missing" };
      if (entry.is === "removed") return { is: "unclear" };
      let left = ["the server that received it can still run it"];
      if (entry.is === "committed") {
        const members = replicas() || [];
        left = members.flatMap((name) => {
          const status = entry.finished.get(name);
          return status === "0"
            ? []
            : [
                name.split("|").at(-1) +
                  (status === undefined
                    ? " has not run it yet"
                    : ` failed to run it (${status.slice(0, 200)})`),
              ];
        });
        if (members.length && !left.length)
          return yield* arrived(step, until, attempt);
      }
      if (Date.now() >= until)
        return open(
          `ClickHouse has this statement in its DDL log, but it is not done everywhere: ${left.join(", and ")}.`,
        );
      yield* Effect.sleep("500 millis");
    }
  });

  /** The committed end of the DDL log, which the server reads from Keeper. */
  const position = Effect.gen(function* () {
    const rows = yield* (yield* Database).rows(
      "SELECT toString(serverUUID()) AS server, toString(max_log_ptr) AS position FROM system.database_replicas WHERE database=currentDatabase() AND NOT is_session_expired AND zookeeper_exception=''",
    );
    return rows.length === 1 ? JSON.stringify(rows[0]) : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

  /**
   * The same right after sending it. Without an entry, an error proves that
   * nothing ran only if the server itself refused the statement, and nothing at
   * all was committed since. Behind a load balancer, another server could answer
   * the second read from an older state of Keeper, so it must be the same one.
   */
  const outcome = Effect.fn("Cluster.outcome")(function* (
    step: Sent,
    attempt: string,
    error: DatabaseError | undefined,
    before: string | undefined,
  ) {
    // It is not in the DDL log. An error can come after some rows were written, so
    // only a missing grant proves that there are none.
    if (step.kind === "insert") {
      if (error)
        return {
          is: rejectedGrant(error, step.target, true) ? "refused" : "unclear",
        } as const;
      return yield* landed(
        step,
        attempt,
        Date.now() + (yield* ReplicaWait),
      ).pipe(
        Effect.catch((cause) =>
          Effect.succeed(
            open(
              `${accepted} But Clickbox could not check that every replica has the rows. ${cause.message}`,
            ),
          ),
        ),
      );
    }
    const found = yield* follow(step, attempt, !error, yield* ReplicaWait).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          if (!error)
            return open(
              `ClickHouse accepted this statement, but Clickbox could not check that every replica has the change. ${cause instanceof Error ? cause.message : ""}`,
            );
          // Only an ALTER needs the grant for the log. An account without it can
          // still rely on the position below, which every commit moves.
          const denied =
            cause._tag === "DatabaseError" &&
            cause.reason === "ACCESS_DENIED" &&
            !(yield* (yield* Database).granted!(keeperGrant).pipe(
              Effect.orElseSucceed(() => true),
            ));
          return { is: denied ? "missing" : "unclear" } as const;
        }),
      ),
    );
    return found.is === "missing" &&
      error &&
      refusal(error) &&
      before !== undefined &&
      before === (yield* position)
      ? ({ is: "refused" } as const)
      : found;
  });
  /** The replicas of the database, once a check has seen all of them. */
  const replicas = () =>
    first && (JSON.parse(first) as { target: string[] }).target;
  return {
    check,
    checkSources,
    extend,
    replicas,
    checked: () => first,
    advise,
    checkPlain,
    hold,
    start,
    obstacle,
    follow,
    arrived,
    landed,
    ready,
    complete,
    throughViews,
    checkInserts,
    position,
    versionBefore,
    /** Whether a step changes the definition of a replicated table. */
    changes: (step: Step) => state.alters.has(step.path),
    repaired,
    outcome,
  };
};
export type Cluster = ReturnType<typeof make>;
/** What to do about an open attempt of `migrate apply`. */
export const lookAgain =
  " Nothing needs to be sent again, and no later statement was sent. Once this is solved, run migrate apply or migrate resolve, which look at Keeper again.";

// Not one that says nothing about the statement, and not one of another replica.
export const refusal = (error: DatabaseError) =>
  serverException(error) &&
  !/TIMEOUT|KEEPER|NETWORK|SOCKET|UNFINISHED|UNKNOWN_STATUS|ABORTED|CANCEL/.test(
    error.reason ?? "",
  ) &&
  !/There was an error on /.test(
    error.cause instanceof Error ? error.cause.message : "",
  );

export const ActiveCluster = Context.Reference<Cluster | undefined>(
  "clickbox/ActiveCluster",
  { defaultValue: () => undefined },
);
/** Runs a command that writes, for a project with or without replicated tables. */
export const onCluster = Effect.fn("Cluster.run")(function* <A, E, R>(
  project: Project,
  id: string | undefined,
  command: Effect.Effect<A, E, R>,
  jobs = false,
) {
  // Part of a command that already has one. It keeps the replicas of its start.
  if (yield* ActiveCluster) return yield* command;
  const state = yield* stateOf(project);
  // Also after the last one is dropped, because the history stays shared.
  if (!state.ever) return yield* command;
  if (!id)
    return yield* fault(
      ".clickbox.json",
      "Replicated tables need a project ID, because the history is shared. Run clickbox migrate init.",
    );
  const cluster = make(state, project, jobs);
  const db = yield* Database;
  return yield* command.pipe(
    Effect.provideService(Database, db.withSettings!(settings)),
    Effect.provideService(JournalReplicas, cluster.check),
    Effect.provideService(SharedJournal, true),
    Effect.provideService(ActiveCluster, cluster),
  );
});

/** Reads the history for a command that writes nothing to the database. */
export const readHistory = Effect.fn("Cluster.readHistory")(function* <A, E, R>(
  project: Project,
  read: Effect.Effect<A, E, R>,
) {
  const { ever } = yield* stateOf(project);
  return yield* Effect.provideService(read, SharedJournal, ever);
});

/** For a preview of a command that checks the replicas before it writes. */
export const warnStop =
  (command: string) =>
  <A, E extends object, R>(checks: Effect.Effect<A, E, R>) =>
    checks.pipe(
      Effect.timeout("8 seconds"),
      Effect.asVoid,
      Effect.catch((error) =>
        Console.error(
          `Clickbox: ${command} would stop. ` +
            ("reason" in error && typeof error.reason === "string"
              ? error.reason
              : "Could not check the replicas."),
        ),
      ),
    );

/** Warns about what would stop a command. False if this is another project. */
export const adviseCluster = Effect.fn("Cluster.advise")(function* (
  project: Project,
  command = "migrate apply",
  jobs = false,
) {
  const state = yield* stateOf(project);
  if (!state.ever) return false;
  yield* make(state, project, jobs)
    .check([...project.steps, ...project.external][0]!.path)
    .pipe(warnStop(command));
  return true;
});
