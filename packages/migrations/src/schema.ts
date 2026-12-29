import { replayBatches } from "./replay.ts";
import { byRevision, type Event } from "./plan.ts";
import { fault, type InvalidMigration } from "./changes.ts";
import { securityDrift } from "./view-security.ts";
import { Database } from "@clickbox/core";
import { DefinitionText, definitionText } from "@clickbox/core/exact";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { definedViews, emptyDictionary, localView } from "./definition.ts";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { externalSteps, readSteps, type MigrationSteps } from "./source.ts";
import { plainSteps, refuseExternal, withReplicated } from "./replicated.ts";
import { validateReplay } from "./validate.ts";
import { batchKey, exchange, type ReplacedDictionary } from "./model.ts";
import { readDictionary, takenAway } from "@clickbox/core/dictionary";
import { editorTokens } from "@clickbox/core/lexer";
import { creationOrder, usedDictionaries } from "./order.ts";
import {
  checkExchange,
  checkNewQuery,
  checkOrdinaryViews,
  checkViewWrites,
  recordSources,
  type SourceColumns,
  uncertainQueries,
  viewChecks,
} from "./view-writes.ts";
import {
  align,
  alignLive,
  asShown,
  differences,
  liveDifferences,
  hasIdentity,
  readSchema,
  replayed,
  replayReason,
  tables,
  type Snapshot,
} from "./catalog.ts";
import { createdBy, creates } from "./objects.ts";

export const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export {
  align,
  alignLive,
  fault,
  asShown,
  differences,
  liveDifferences,
  readSchema,
  replayed,
  replayReason,
  type Snapshot,
};
export const inspectSchema = Effect.fn("Schema.inspect")(function* (
  names?: ReadonlySet<string>,
  identities?: Map<string, string>,
) {
  const db = yield* Database;
  return yield* readSchema(db, names, false, identities);
});
// Read live objects and give those that match the expected definition its text.
export const inspectAgainst = Effect.fn("Schema.inspectAgainst")(function* (
  expected: Snapshot,
  steps: MigrationSteps,
  names: ReadonlySet<string>,
  identities?: Map<string, string>,
) {
  return yield* alignLive(
    yield* Database,
    expected,
    steps,
    yield* inspectSchema(names, identities),
  );
});
// schema/ beside the migrations directory holds the desired definitions.
export const desiredDirectory = Effect.fn("Schema.desiredDirectory")(function* (
  root: string,
) {
  const directory = resolve(root, "..", "schema");
  if (directory === resolve(root))
    return yield* fault(
      root,
      "The migrations directory cannot be named schema when a saved schema is used. Move the migrations or the definitions.",
    );
  return directory;
});
/** The definitions of schema/ in the order in which to create them. */
export const inOrder = (steps: MigrationSteps) =>
  creationOrder(steps, (s) => ({
    name: s.target,
    sql: s.sql,
    kind:
      s.kind === "storedView" ? "stored view" : (createdBy(s.kind) ?? "table"),
  }));
export const definitions = Effect.fn("Schema.definitions")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(directory)))
    return yield* fault(
      directory,
      "Missing schema directory. Add CREATE statements or run migrate adopt.",
    );
  const files = (yield* fs.readDirectory(directory, { recursive: true }))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (!files.length)
    return yield* fault(
      directory,
      "No SQL definitions. Refusing to infer deletions.",
    );
  const steps = yield* readSteps(directory, [files]);
  const seen = new Set<string>();
  for (const s of steps) {
    if (!creates(s))
      return yield* fault(
        s.path,
        "Desired schema files may contain only CREATE statements.",
      );
    if (seen.has(s.target))
      return yield* fault(s.path, "Duplicate definition for " + s.target);
    seen.add(s.target);
  }
  // Replay would speak of earlier migrations.
  const dictionaries = new Set(
    steps.filter((s) => s.kind === "dictionary").map((s) => s.target),
  );
  for (const s of steps) {
    for (const name of (yield* usedDictionaries(s.sql)).keys())
      if (!dictionaries.has(name))
        return yield* fault(
          s.path,
          `${s.target} uses the dictionary ${name}, which schema/ does not define. Add its CREATE DICTIONARY to schema/.`,
        );
    if (s.kind === "dictionary" && s.source && !seen.has(s.source))
      return yield* fault(
        s.path,
        `Dictionary ${s.target} reads ${s.source}, which schema/ does not define.`,
      );
  }
  return yield* inOrder(steps);
});

// Contracts are never written by migrations. Validate the whole history
// before any of it reaches an engine.
export const checkOwnership = Effect.fn("Schema.checkOwnership")(function* (
  external: MigrationSteps,
  steps: MigrationSteps,
) {
  const contracts = new Set(external.map((s) => s.target));
  for (const step of steps)
    if (
      contracts.has(step.target) ||
      ((step.kind === "renameTable" || step.kind === "exchangeTables") &&
        contracts.has(step.to)) ||
      (step.kind === "view" && contracts.has(step.destination))
    )
      return yield* fault(step.target, "Cannot write to an external table.");
    else if (
      step.kind === "dictionary" &&
      step.source !== undefined &&
      contracts.has(step.source)
    )
      return yield* fault(
        step.target,
        `A dictionary cannot read the external table ${step.source} yet.`,
      );
});
const checkReplay = Effect.fn("Schema.checkReplay")(function* (
  external: MigrationSteps,
  steps: MigrationSteps,
) {
  yield* checkOwnership(external, steps);
  return yield* validateReplay([...external, ...steps]);
});
/** Why a statement that needs the rows of a dictionary cannot be applied. */
export const needsRows = (dictionary: string) =>
  `ClickHouse already needs the rows of the dictionary ${dictionary} to run this statement, so it would fail while the source is down, and a row could decide a type. The key of a dictGet or dictHas here is the same for every row. Use a key that depends on the row, and not a constant, a column whose default is a constant, or an ALIAS of one.`;
// ClickHouse accepts every replacement, and then inserts and queries fail or find
// other rows. So compare both definitions, with the types that ClickHouse reads.
const checkReplaced = Effect.fn("Schema.checkReplaced")(function* (
  step: MigrationSteps[number],
  before: Pick<Snapshot[number], "sql" | "columns">,
  after: Pick<Snapshot[number], "sql" | "columns">,
  users: ReplacedDictionary["users"],
) {
  const read = ({ sql, columns }: typeof before) =>
    Effect.map(editorTokens(sql), (tokens) =>
      readDictionary(tokens, true, new Map(columns)),
    );
  const [old, current] = [yield* read(before), yield* read(after)];
  if ("refused" in old || "refused" in current)
    return yield* fault(
      step.path,
      `Cannot compare the two definitions of ${step.target}. Use DROP DICTIONARY and CREATE DICTIONARY.`,
    );
  const taken = takenAway(old, current);
  for (const { by, attributes } of users) {
    const name = [...attributes].find((a) => taken.attributes.has(a));
    const { was, is } = taken.attributes.get(name ?? "") ?? {};
    const reason = taken.key
      ? "the new definition has another key, range or kind of layout, so the lookup could fail or find another row"
      : name === undefined
        ? undefined
        : is === undefined
          ? `the new definition has no attribute ${name}, so inserts or queries there would fail`
          : `its attribute ${name} changes from ${was} to ${is}, so inserts or queries there could fail`;
    if (reason)
      return yield* fault(
        step.path,
        `Dictionary ${step.target} is used by ${by}, and ${reason}. Remove that use in an earlier statement, and add it again after this one.`,
      );
  }
});
const replayStep = Effect.fn("Schema.replayStep")(function* (
  step: MigrationSteps[number],
  dictionaries: Map<string, string> = new Map(),
  // Gets each dictionary whose rows the statement already needs.
  needed?: (dictionary: string) => Effect.Effect<void, InvalidMigration>,
  replaced?: ReplacedDictionary,
) {
  const db = yield* Database;
  // Also a dictionary whose state is not known.
  const loaded = db
    .rows(
      `SELECT name, ${definitionText("create_table_query")} AS sql FROM system.tables WHERE database = currentDatabase() AND engine = 'Dictionary' AND name NOT IN (SELECT name FROM system.dictionaries WHERE database = currentDatabase() AND status = 'NOT_LOADED') ORDER BY name`,
    )
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Array(
            Schema.Struct({ name: Schema.String, sql: DefinitionText }),
          ),
        ),
      ),
      Effect.mapError(() =>
        fault(
          step.path,
          "Schema replay cannot read the state of dictionaries.",
        ),
      ),
    );
  // Describing a query in an earlier check can load one too.
  if (needed)
    for (const { sql } of yield* loaded)
      yield* db.command(sql.replace(/^CREATE/, "CREATE OR REPLACE"));
  const [old] = replaced ? yield* readSchema(db, new Set([step.target])) : [];
  // A replay must not run on a schedule. STOP VIEWS stops only existing views.
  const statements = creates(step, "materialized view")
    ? [
        yield* localView(step.sql),
        ...("refresh" in step && step.refresh ? ["SYSTEM STOP VIEWS"] : []),
      ]
    : [creates(step, "view") ? yield* localView(step.sql) : step.sql];
  for (const sql of statements)
    yield* db
      .command(sql)
      .pipe(
        Effect.mapError((e) =>
          fault(step.path, "Schema replay failed: " + replayReason(e)),
        ),
      );
  if (needed) for (const { name } of yield* loaded) yield* needed(name);
  if (step.kind !== "dictionary") return;
  // A seed can need the dictionary, and a replay must not contact its source. So
  // keep the exact definition, and an empty dictionary in its place.
  const [exact] = yield* readSchema(db, new Set([step.target]));
  if (replaced)
    yield* checkReplaced(
      step,
      { ...old!, sql: dictionaries.get(step.target)! },
      exact!,
      replaced.users,
    );
  dictionaries.set(step.target, exact!.sql);
  // ClickHouse refuses to drop one that a default uses.
  if (!step.replace) yield* db.command(`DROP DICTIONARY ${step.target}`);
  yield* db.command(yield* emptyDictionary(step.sql));
});

// A snapshot is reused only for the same DDL, contracts and engine version.
const snapshotCache = Effect.fn("Schema.snapshotCache")(function* (
  root: string,
  key: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = resolve(root, "..", ".clickbox", "cache");
  const file = join(directory, key + ".json");
  const read = Effect.option(
    fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({ digest: Schema.String, state: tables }),
            ),
          ),
        ),
      ),
  ).pipe(
    Effect.map((cached) =>
      cached._tag === "Some" &&
      cached.value.digest === hash([key, cached.value.state])
        ? cached.value.state
        : undefined,
    ),
  );
  const write = (state: Snapshot) =>
    fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.andThen(
          fs.writeFileString(
            file,
            JSON.stringify({ digest: hash([key, state]), state }),
          ),
        ),
        Effect.ignore,
      );
  return { read, write };
});

// Expected schemas for one operation. Steps and contracts are immutable once
// read, so a longer history continues in the engine that replayed its prefix
// and an equal one returns the same snapshot. Any other history starts an
// empty engine. A cached snapshot leaves the engine where it was. Nothing here
// describes the live target, which callers inspect again whenever they need
// it. Never keep one across operations.
export const openReplay = Effect.fn("Schema.openReplay")(function* (
  root?: string,
  useCache = true,
) {
  const external = root ? yield* externalSteps(root) : [];
  yield* refuseExternal(external);
  const plain = yield* plainSteps(external);
  const names = new Set(external.map((s) => s.target));
  const parent = yield* Effect.scope;
  type Engine = {
    scope: Scope.Closeable;
    services: Context.Context<Database>;
    version: unknown;
    contracts: Snapshot;
    done: MigrationSteps;
    sources: SourceColumns;
    // The definition of each dictionary, by name.
    dictionaries: Map<string, string>;
    // The dictionaries whose rows an applied statement already needed.
    exempt: Set<string>;
    // The first statement that did, for each of them.
    early: { dictionary: string; path: string }[];
    state?: Snapshot;
  };
  let engine: Engine | undefined;
  const start = Effect.fn("Schema.startReplay")(function* () {
    // One process can hold only one embedded data directory.
    if (engine) yield* Scope.close(engine.scope, Exit.void);
    engine = undefined;
    const scope = yield* Scope.fork(parent);
    const services = yield* Layer.buildWithScope(Database.chdb, scope);
    const { version, contracts } = yield* Effect.gen(function* () {
      const db = yield* Database;
      const version = yield* db.rows("SELECT version() AS version");
      yield* Effect.forEach(plain, (step) => replayStep(step), {
        discard: true,
      });
      return {
        version,
        contracts: external.length
          ? yield* withReplicated(
              yield* replayed(yield* inspectSchema(), plain),
              external,
            )
          : [],
      };
    }).pipe(
      Effect.provideContext(services),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    return (engine = {
      scope,
      services,
      version,
      contracts,
      done: [],
      sources: new Map(),
      dictionaries: new Map(),
      exempt: new Set(),
      early: [],
    });
  });
  const runPlain = Effect.fn("Schema.reconstruct")(function* (
    steps: MigrationSteps,
    // Seeds here also run, because an insert can fail in a view that a later
    // statement drops. Views here must be able to write if they still exist at
    // the end.
    created: MigrationSteps = [],
    // A view must be able to write right after each MODIFY QUERY here.
    unapplied: MigrationSteps = [],
    // These must not need the rows of a dictionary. An applied statement cannot
    // be edited any more, and a newer engine can find that it needs some.
    fresh: MigrationSteps = [],
  ) {
    const edges = yield* checkReplay(external, steps);
    if (created.length && edges.unmet) return yield* edges.unmet;
    const paths = new Set(created.map((s) => s.path));
    const defined = yield* definedViews(steps);
    const views = defined.filter(
      (s) => creates(s, "materialized view") && paths.has(s.path),
    );
    const ddl = steps.filter((s) => s.kind !== "insert");
    const replay = steps.filter(
      (s) => s.kind !== "insert" || paths.has(s.path),
    );
    // An empty history has no schema. Contracts still have to replay.
    if (!replay.length && !external.length) return [];
    // With rows, a merge could load a dictionary during any statement. So
    // `checked` replays without the seeds first.
    const probe =
      replay.length === ddl.length &&
      steps.some((s) => s.kind === "dictionary");
    // Nobody can edit the rest of a migration once a part of it is applied.
    const pending = new Set(fresh.map((s) => s.path));
    const begun = new Set(
      steps.filter((s) => !pending.has(s.path)).map((s) => batchKey(s.path)),
    );
    const refused = new Set(
      probe ? [...pending].filter((path) => !begun.has(batchKey(path))) : [],
    );
    let current: Engine = engine ?? (yield* start());
    const frozen = viewChecks(steps, [...created, ...unapplied]);
    const queries = new Set(
      unapplied
        .filter((s) => s.kind === "modifyQuery" || s.kind === "exchangeTables")
        .map((s) => s.path),
    );
    const continues =
      current.done.length <= replay.length &&
      !current.done.some(
        (s, i) =>
          queries.has(s.path) ||
          frozen.has(s.path) ||
          // The same SQL can come from another file now.
          refused.has(replay[i]!.path),
      ) &&
      current.done.every((s, i) => s.sql.trim() === replay[i]!.sql.trim());
    if (
      !views.length &&
      continues &&
      current.state &&
      current.done.length === replay.length
    )
      return current.state;
    const cache =
      root && useCache
        ? yield* snapshotCache(
            root,
            hash([
              "schema-v10",
              [...names],
              current.version,
              [...external, ...ddl].map((s) => s.sql),
              ...(views.length ? [views.map((s) => s.sql)] : []),
              ...(queries.size
                ? [{ unapplied: ddl.map((s) => queries.has(s.path)) }]
                : []),
              ...(frozen.size
                ? [{ frozen: ddl.map((s) => frozen.has(s.path)) }]
                : []),
              ...(refused.size
                ? [{ refused: ddl.map((s) => refused.has(s.path)) }]
                : []),
            ]),
          )
        : undefined;
    // A DDL snapshot never proves a seed INSERT will execute.
    if (cache && replay.length === ddl.length) {
      const cached = yield* cache.read;
      if (cached) return cached;
    }
    if (!continues) current = yield* start();
    const rest = replayBatches(replay.slice(current.done.length), frozen);
    // A failed statement leaves an engine that matches no history.
    engine = undefined;
    const outdated = (path: string) =>
      checkOrdinaryViews(steps, path, edges, current.sources);
    const state = yield* Effect.gen(function* () {
      for (const step of rest) {
        if (step.kind === "exchangeTables") {
          yield* checkExchange(
            step,
            queries.has(step.path)
              ? defined.slice(
                  0,
                  defined.findIndex((s) => s.path === step.path),
                )
              : [],
            edges,
            replayStep(step),
          );
          if (frozen.has(step.path)) yield* outdated(step.path);
          continue;
        }
        yield* checkNewQuery(
          step.kind === "modifyQuery"
            ? defined.find((s) => s.path === step.path)
            : undefined,
          queries.has(step.path) ? edges : undefined,
          replayStep(
            step,
            current.dictionaries,
            probe
              ? (dictionary) => {
                  // Each later ALTER of a table loads it again, also one that
                  // has nothing to do with the lookup.
                  if (current.exempt.has(dictionary)) return Effect.void;
                  if (refused.has(step.path))
                    return Effect.fail(fault(step.path, needsRows(dictionary)));
                  current.exempt.add(dictionary);
                  current.early.push({ dictionary, path: step.path });
                  return Effect.void;
                }
              : undefined,
            edges.replacedDictionaries.get(step.path),
          ),
        );
        // No default uses it any more, or ClickHouse would refuse the drop. After
        // a replacement they still do, and need the rows of the new one.
        if (step.kind === "dropDictionary") current.exempt.delete(step.target);
        yield* recordSources(step, edges, current.sources);
        if (frozen.has(step.path)) yield* outdated(step.path);
      }
      yield* checkViewWrites(views, edges);
      const found = (yield* inspectSchema()).map((t) =>
        t.engine === "Dictionary"
          ? { ...t, sql: current.dictionaries.get(t.name) ?? t.sql }
          : t,
      );
      return (yield* replayed(found, [...plain, ...ddl])).filter(
        (t) => !names.has(t.name),
      );
    }).pipe(
      Effect.provideContext(current.services),
      Effect.onError(() => Scope.close(current.scope, Exit.void)),
    );
    engine = { ...current, done: replay, state };
    if (cache) yield* cache.write(state);
    return state;
  });
  const run = Effect.fnUntraced(function* (
    steps: MigrationSteps,
    ...rest: MigrationSteps[]
  ) {
    const state = yield* runPlain(yield* plainSteps(steps), ...rest);
    return yield* withReplicated(state, steps);
  });
  const contracts = Effect.gen(function* () {
    if (!external.length) return [];
    return (engine ?? (yield* start())).contracts;
  });
  return {
    at: (steps: MigrationSteps, unapplied: MigrationSteps = []) =>
      run(steps, [], unapplied, unapplied),
    // Also runs the seeds and checks the views among the created steps. What a
    // new seed does can depend on the rows of earlier ones, so run those too.
    // One of them can fail, in a view that a created step drops. Its outcome is
    // already known, so leave the earlier seeds out then.
    checked: (
      steps: MigrationSteps,
      known?: MigrationSteps,
      unapplied = known ?? uncertainQueries(steps, external.length > 0),
    ) => {
      const created = known ?? steps;
      // Without them, nothing tells which statements are applied.
      const fresh = known ? unapplied : [];
      const paths = new Set(created.map((s) => s.path));
      const seeds = created.some((s) => s.kind === "insert")
        ? steps.filter((s) => s.kind === "insert" && !paths.has(s.path))
        : [];
      const probed =
        steps.some((s) => s.kind === "dictionary") &&
        created.some((s) => s.kind === "insert")
          ? run(steps, [], [], fresh)
          : Effect.void;
      return Effect.andThen(
        probed,
        run(steps, [...seeds, ...created], unapplied, fresh),
      ).pipe(
        Effect.catchIf(
          (error) =>
            error._tag === "InvalidMigration" &&
            seeds.some((s) => s.path === error.path),
          () => run(steps, created, unapplied, fresh),
        ),
      );
    },
    contracts,
    external,
    /** The first statement that needs the rows of each dictionary. */
    early: Effect.fnUntraced(function* (steps: MigrationSteps) {
      yield* run(steps);
      return engine?.early ?? [];
    }),
  };
});

export const reconstruct = Effect.fn("Schema.reconstructOnce")(function* (
  steps: MigrationSteps,
  cacheRoot?: string,
  root = cacheRoot,
  unapplied?: MigrationSteps,
) {
  const replay = yield* openReplay(root, cacheRoot !== undefined);
  return yield* replay.at(steps, unapplied);
}, Effect.scoped);
// Warnings for offline checks, which cannot know what is applied.
export const earlyLookups = Effect.fn("Schema.earlyLookups")(function* (
  steps: MigrationSteps,
  root: string,
) {
  // A cached schema does not have them.
  const replay = yield* openReplay(root, false);
  return (yield* replay.early(steps)).map(({ dictionary, path }) => ({
    path,
    reason: `${needsRows(dictionary)} migrate plan refuses this statement if no part of its migration is applied yet.`,
  }));
}, Effect.scoped);
// The same, for a schema that is about to be used.
export const reconstructChecked = Effect.fn("Schema.reconstructChecked")(
  function* (steps: MigrationSteps, root: string, useCache = true) {
    const replay = yield* openReplay(root, useCache);
    return yield* replay.checked(steps);
  },
  Effect.scoped,
);

export function tableIds(
  tables: readonly { name: string; uuid: string; engine?: string }[],
) {
  return JSON.stringify(
    tables
      .filter((t) => hasIdentity(t.engine) && !/^0[-0]+$/.test(t.uuid))
      .map((t) => [t.name, t.uuid]),
  );
}

const decodeIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Tuple([Schema.String, Schema.String.check(Schema.isUUID())]),
    ),
  ),
);

// Journal rows arrive unordered. Follow table lifetimes in migration order,
// then apply any explicit acknowledgements at each migration boundary.
export const recordedIdentities = Effect.fn("Schema.recordedIdentities")(
  function* (steps: MigrationSteps, events: readonly Event[]) {
    const ids = new Map<string, string>();
    const byPath = Map.groupBy(
      events.filter((e) => e.table_ids),
      (e) => e.path,
    );
    // Every refresh gives the TO table of such a view another UUID. DROP VIEW
    // records the last one, and only then does it identify the table again.
    const replaced = new Map<string, string>();
    const apply = Effect.fn("Schema.readIds")(function* (event: Event) {
      for (const [name, uuid] of yield* decodeIds(event.table_ids!))
        if (![...replaced.values()].includes(name)) ids.set(name, uuid);
    });
    for (const event of events)
      if (event.phase === "adopted" && event.table_ids) yield* apply(event);
    // One event can cover every statement of an accepted migration.
    const accepted = Map.groupBy(
      events.filter((e) => e.phase === "accepted" && e.table_ids),
      (e) =>
        steps.findLast(
          (s) => s.path === e.path || s.path.startsWith(e.path + "/"),
        )?.path,
    );
    for (const step of steps) {
      if (step.kind === "dropTable" || step.kind === "renameTable") {
        const uuid = ids.get(step.target);
        ids.delete(step.target);
        if (uuid && step.kind === "renameTable") ids.set(step.to, uuid);
      }
      if (step.kind === "exchangeTables") exchange(ids, step.target, step.to);
      if (step.kind === "dropView") {
        replaced.delete(step.target);
        // Only a view that keeps its own rows has one.
        ids.delete(step.target);
      }
      if (step.kind === "view" && step.replaces) {
        replaced.set(step.target, step.destination);
        ids.delete(step.destination);
      }
      for (const event of accepted.get(step.path) ?? []) yield* apply(event);
      const group = byPath.get(step.path) ?? [];
      for (const event of group)
        if (event.phase === "succeeded" || event.phase === "verified")
          yield* apply(event);
      for (const event of group
        .filter((e) => e.phase === "identity")
        .sort(byRevision))
        yield* apply(event);
    }
    return ids;
  },
);

export type Replay = Effect.Success<ReturnType<typeof openReplay>>;
export type Expected = {
  readonly expected: Snapshot;
  readonly contracts: Snapshot;
  // The migrations that the contracts were replayed from.
  readonly external: MigrationSteps;
};
export const expectedFrom = Effect.fn("Schema.expected")(function* (
  replay: Replay,
  steps: MigrationSteps,
  created: MigrationSteps = [],
) {
  const expected = yield* replay.checked(steps, created);
  return {
    expected,
    contracts: yield* replay.contracts,
    external: replay.external,
  };
});
const expectedSchema = (steps: MigrationSteps, root?: string) =>
  openReplay(root).pipe(
    Effect.flatMap((replay) => expectedFrom(replay, steps)),
    Effect.scoped,
  );

// Always reads the target again. Only the expected side can be passed in.
export const drift = Effect.fn("Schema.drift")(function* (
  applied: MigrationSteps,
  root?: string,
  justApplied: MigrationSteps = [],
  events: readonly Event[] = [],
  known?: Expected,
) {
  const { expected, contracts, external } =
    known ?? (yield* expectedSchema(applied, root));
  if (contracts.length) {
    const mismatches = yield* liveDifferences(
      contracts,
      yield* inspectAgainst(
        contracts,
        external,
        new Set(contracts.map((t) => t.name)),
      ),
    );
    if (mismatches.length)
      return yield* fault(
        mismatches.map((c) => c.name).join(", "),
        "External schema changed. Review schema pull --external before deployment.",
      );
  }
  const owned = new Set(expected.map((t) => t.name));
  // Verify removals at dispatch. Later reuse of a retired name is unmanaged.
  for (const step of justApplied)
    if (
      step.kind === "renameTable" ||
      step.kind === "dropView" ||
      step.kind === "dropDictionary" ||
      step.kind === "dropTable"
    )
      owned.add(step.target);
  const live = new Map<string, string>();
  const actual = yield* inspectAgainst(expected, applied, owned, live);
  const recorded = yield* recordedIdentities(applied, events);
  const replacements = [...recorded].flatMap(([name, before]) => {
    const after = actual.some((t) => t.name === name && hasIdentity(t.engine))
      ? live.get(name)
      : undefined;
    return after && before !== after
      ? [{ name, change: "replaced", before, after }]
      : [];
  });
  return {
    expected,
    actual,
    replacements,
    changes: [
      ...(yield* Effect.forEach(
        yield* liveDifferences(expected, actual),
        (change) =>
          Effect.map(securityDrift(change), (security) => ({
            ...change,
            ...security,
          })),
      )),
      ...replacements,
    ],
    // The UUIDs of the tables and dictionaries, from the read of their definitions.
    identities: live,
  };
});
