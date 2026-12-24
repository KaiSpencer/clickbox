import { AnalysisEngine, Database } from "@clickbox/core";
import {
  hasIdentity,
  hiddenOf,
  hiddenTable,
  isView,
  sameColumns,
  shownDictionary,
  storedDefinition,
} from "./catalog.ts";
import { kindOf } from "./changes.ts";
import { withoutColumns } from "./definition.ts";
import { drift, hash, openReplay, tableIds } from "./schema.ts";
import { nameFaults, parseChanges } from "./generate.ts";
import { hiddenReason, hidingValues } from "./hidden.ts";
import {
  DefinitionName,
  DefinitionText,
  definitionText,
} from "@clickbox/core/exact";
import { portable } from "./portable.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { JournalName, backfillTable, MigrationJournal } from "./journal.ts";
import { atomicOnly, needsUuids } from "./deploy.ts";
import { checkReplacedTables, replacingViews } from "./live-views.ts";
import { localAnalysis } from "./local.ts";
import {
  creationOrder,
  dictionaryOf,
  dictionarySource,
  ordered,
  usedDictionaries,
} from "./order.ts";
import { plan, withoutCopies } from "./plan.ts";
import {
  ActiveCluster,
  isShared,
  onCluster,
  warnStop,
  type Project,
} from "./cluster.ts";
import {
  discover,
  load,
  externalSteps,
  initialize,
  InvalidMigration,
  projectId,
  readSteps,
} from "./source.ts";
import { adviseReplicas, checkReplicas } from "./replicas.ts";
import { plainSteps, refuseExternal } from "./replicated.ts";
import { engines, validateDeployment } from "./validate.ts";
import { creates, objectOf, storedView } from "./objects.ts";

const metadata = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      database: Schema.String,
      name: Schema.String,
      engine: Schema.String,
      uuid: Schema.String,
      create_table_query: DefinitionText,
    }),
  ),
);
// The engines the migration runner accepts, plus views and dictionaries.
const adoptable: readonly string[] = [
  ...engines,
  ...engines.map((name) => "Replicated" + name),
  "MaterializedView",
  "View",
  "Dictionary",
];
const reject = (path: string, reason: string) =>
  new InvalidMigration({ path, reason });

const columnsOf = Effect.fn("Adopt.columnsOf")(function* (table: string) {
  const db = yield* Database;
  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({ column: Schema.Tuple([DefinitionName, DefinitionText]) }),
    ),
  )(
    yield* db.rows(
      `SELECT (${definitionText("c.name")}, ${definitionText("c.type")}) AS column FROM system.columns AS c WHERE database = currentDatabase() AND table = {table:String} ORDER BY position`,
      { table },
    ),
  );
  return rows.map(({ column }) => column);
});

const inspect = Effect.fn("Adopt.inspect")(function* (
  selected: readonly string[],
) {
  const db = yield* Database;
  // SHOW TABLES for the current database covers discovery. Explicit lists
  // instead require each requested object to be present below.
  if (!selected.length) {
    const denied = reject(
      "adopt",
      "Cannot verify database-wide SHOW TABLES. Grant SHOW TABLES on this database or select every intended object with --table.",
    );
    const grants = yield* db
      .rows("CHECK GRANT SHOW TABLES ON *")
      .pipe(Effect.mapError(() => denied));
    if (
      !Schema.is(Schema.Tuple([Schema.Struct({ result: Schema.Literal(1) })]))(
        grants,
      )
    )
      return yield* denied;
  }
  const rows = yield* metadata(
    yield* db.rows(`SELECT database, name, engine, toString(uuid) AS uuid, ${definitionText("t.create_table_query")} AS create_table_query
    FROM system.tables AS t WHERE database = currentDatabase()
    AND database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')
    AND NOT (database = 'clickbox' AND name = 'migrations')
    AND name != '_clickbox_migrations' AND is_temporary = 0
    ORDER BY engine = 'MaterializedView', name`),
  );
  const journal = yield* JournalName;
  const objects = [];
  const files = new Set<string>();
  for (const name of selected)
    if (!rows.some((row) => row.name === name))
      return yield* reject(
        name,
        "Missing or invisible on this target. Verify the database and metadata privileges.",
      );
  const described = rows.map((row) => ({
    ...row,
    sql: row.create_table_query,
  }));
  // The tables that hold the rows of a view belong to that view.
  const held = new Set(
    described.flatMap((row) =>
      row.engine === "MaterializedView"
        ? (hiddenOf(row, described)?.name ?? [])
        : [],
    ),
  );
  const unsupported: string[] = [];
  const skipped: string[] = [];
  for (const row of described) {
    if (
      [journal, backfillTable(journal)].includes(row.database + "." + row.name)
    )
      continue;
    if (selected.length && !selected.includes(row.name)) continue;
    if (!selected.length && hiddenTable.test(row.name)) {
      if (!held.has(row.name)) skipped.push(row.name);
      continue;
    }
    // A table can have this engine too, to read a dictionary as a table.
    if (
      row.engine === "Dictionary" &&
      /^CREATE TABLE\b/.test(row.create_table_query)
    ) {
      unsupported.push(row.name + " (table with ENGINE = Dictionary)");
      continue;
    }
    const hidden = reject(
      row.name,
      "This dictionary has inline credentials, or something else that Clickbox does not support, so its definition is not shown. To adopt it, put its address and credentials in a named collection on the server, create it again with that collection, and adopt again. Otherwise select other objects with --table.",
    );
    // Before anything else reads the definition, which can hold a password.
    if (
      row.engine === "Dictionary" &&
      (yield* shownDictionary(row.name, row.create_table_query)) !==
        row.create_table_query
    )
      return yield* hidden;
    const stored = yield* storedDefinition(db, row, described);
    const hiddenRow = hiddenOf(row, described);
    if (row.engine === "MaterializedView" && !stored && hiddenRow)
      return yield* reject(
        row.name,
        "This materialized view has no explicit TO table. Clickbox supports that only without REFRESH. Select other objects with --table.",
      );
    if (stored && /^[0-]*$/.test(row.uuid))
      return yield* reject(
        row.name,
        "This materialized view has no explicit TO table. Clickbox supports that only in a database that gives views a UUID, such as one with the Atomic engine. Select other objects with --table.",
      );
    // Any other name is refused below.
    if (stored && hiddenRow && /^[a-z_]\w*$/i.test(row.name))
      yield* sameColumns(
        row.name,
        yield* columnsOf(row.name),
        yield* columnsOf(hiddenRow.name),
      );
    const { sql, engine } = stored
      ? { sql: stored, engine: storedView }
      : yield* portable(row.create_table_query, row.database, row.engine);
    // A migration takes less than a target can have, such as no NULL source.
    if (engine === "Dictionary" && !(yield* dictionaryOf(sql)))
      return yield* hidden;
    if (
      !/^[a-z_]\w*$/i.test(row.name) ||
      !(adoptable.includes(engine) || stored) ||
      !row.create_table_query
    ) {
      unsupported.push(row.name + " (" + row.engine + ")");
      continue;
    }
    const key = row.name.toLowerCase();
    if (files.has(key))
      return yield* reject(
        row.name,
        "Object names would collide on case-insensitive filesystems.",
      );
    files.add(key);
    objects.push({ name: row.name, engine, sql, uuid: row.uuid });
  }
  if (unsupported.length)
    return yield* reject(
      unsupported.join(", "),
      "Unsupported or incomplete definitions. " +
        (selected.length
          ? "Remove these names from the selected objects."
          : "Select supported objects with --table."),
    );
  // Everything that adopt and pull write comes from these definitions.
  const hiding = yield* hidingValues(objects);
  if (hiding.length)
    return yield* reject(
      hiding.map((o) => o.name).join(", "),
      hiddenReason("Select other objects with --table."),
    );
  if (!objects.length)
    return yield* reject(
      "adopt",
      "No visible application tables. Check CLICKBOX_URL and metadata permissions.",
    );
  return {
    objects: yield* creationOrder(objects, ordered),
    skipped,
    // Everything in the database, by name.
    live: new Map(rows.map((row) => [row.name, row.engine])),
  };
});

// Clickbox identifies a table by its UUID, unless it also manages the view that
// changes it on every refresh.
const checkReplaced = Effect.fn("Adopt.checkReplaced")(function* (
  objects: Effect.Success<ReturnType<typeof inspect>>["objects"],
) {
  const views = yield* replacingViews(
    objects.filter((o) => !isView(o.engine)).map((o) => o.name),
    new Set(
      objects
        .filter((o) => objectOf(o.engine) === "materialized view")
        .map((o) => o.name),
    ),
  );
  for (const [table, view] of views)
    return yield* reject(
      table,
      `View ${view} replaces this table on every refresh. Adopt that view too if it is in this database, or select other objects with --table.`,
    );
});

const capture = Effect.fn("Adopt.capture")(function* (
  root: string,
  selected: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const schema = path.resolve(root, "..", "schema");
  if ((yield* fs.exists(root)) && (yield* discover(root)).length)
    return yield* reject(
      root,
      "History already exists. Use adopt --apply to verify a saved baseline.",
    );
  if (yield* fs.exists(schema))
    return yield* reject(
      schema,
      "Refusing to overwrite an existing schema directory.",
    );
  const { objects, skipped, live } = yield* inspect(selected);
  yield* checkReplaced(objects);
  const dir =
    new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "_adopt";
  const file = path.join(dir, "migration.sql");
  const sql = objects.map((o) => o.sql).join("\n\n") + "\n";
  // Validate in a disposable workspace before publishing any project files.
  const temp = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(temp, dir));
  yield* fs.writeFileString(path.join(temp, file), sql);
  // Name the object rather than the temporary baseline when a statement is
  // outside the supported subset, for example non-default table SETTINGS.
  const steps = yield* readSteps(temp, [[file]]).pipe(
    Effect.mapError((error) => {
      if (!(error instanceof InvalidMigration)) return error;
      const [path, index = "1"] = error.path.split("#");
      const object = path === file ? objects[Number(index) - 1] : undefined;
      return object
        ? reject(
            object.name,
            error.reason + ". Select only supported objects with --table.",
          )
        : error;
    }),
  );
  const external = yield* externalSteps(root);
  yield* verifyDefinitions(steps, objects, external, live);
  if (external.length) yield* drift([], root);
  yield* AnalysisEngine.pipe(
    Effect.provide(localAnalysis([...external, ...steps])),
  );
  // No later migration could drop or change one that makes every insert fail.
  const stored = steps.filter((s) => s.kind === "storedView");
  if (stored.length)
    yield* Effect.flatMap(openReplay(root, false), (replay) =>
      replay.checked(steps, stored),
    ).pipe(
      // Only one embedded engine can be open at a time.
      Effect.scoped,
      Effect.catchTag("InvalidMigration", (error) =>
        reject(
          stored.find((s) => s.path === error.path)?.target ?? error.path,
          error.reason +
            " Correct the view first, or select other objects with --table.",
        ),
      ),
    );
  const saved = yield* desiredViews(root, steps);
  yield* initialize(root);
  yield* fs.makeDirectory(schema);
  for (const o of objects)
    yield* fs.writeFileString(
      path.join(schema, o.name + ".sql"),
      (saved.get(o.name) ?? o.sql) + "\n",
      { flag: "wx" },
    );
  yield* fs.makeDirectory(path.join(root, dir));
  yield* fs.writeFileString(path.join(root, file), sql, { flag: "wx" });
  const project = { steps, external };
  if (yield* isShared(project)) {
    const id = yield* projectId(root);
    // The files are written, so this only says what recording them needs.
    yield* onCluster(
      project,
      id,
      Effect.flatMap(ActiveCluster, (cluster) =>
        cluster!.hold(
          dir,
          steps.map((s) => s.target),
        ),
      ),
    ).pipe(warnStop("migrate adopt --apply"));
  } else yield* adviseReplicas({ project: true });
  return {
    baseline: file,
    objects: objects.map((o) => o.name),
    skipped: skipped.length ? skipped : undefined,
    review: objects.some((o) => o.engine === "Dictionary")
      ? "Check the definitions of the dictionaries before you commit them. Clickbox cannot recognise a password in a COMMENT, a default or a WHERE."
      : undefined,
    schema,
    recorded: false,
  };
});

// A live view always lists the columns that it had when it was created. Compare
// them with the columns that its query returns now. A definition without the
// list follows its tables, so save that one where both agree. Go through the
// views in order: another view above can return other columns without its list.
const desiredViews = Effect.fn("Adopt.desiredViews")(function* (
  root: string,
  steps: Effect.Success<ReturnType<typeof readSteps>>,
) {
  const saved = new Map<string, string>();
  if (!steps.some((s) => s.kind === "ordinaryView")) return saved;
  // A refusal leaves no files behind, not even a cache.
  const replay = yield* openReplay(root, false);
  const live = yield* replay.at(steps);
  const outdated: string[] = [];
  const reasons: string[] = [];
  const fixes: string[] = [];
  const base: (typeof steps)[number][] = [];
  for (const step of steps) {
    if (step.kind !== "ordinaryView") {
      base.push(step);
      continue;
    }
    const name = step.target;
    const sql = yield* withoutColumns(step.sql.trim());
    const inferred = { ...step, sql };
    const refused = (error: unknown) => error instanceof InvalidMigration;
    const state = yield* replay
      .at([...base, inferred])
      .pipe(Effect.catchIf(refused, () => Effect.succeed(undefined)));
    if (!state) {
      // Its query can fail already, or only once a view above is replaced.
      yield* replay.at([...steps.slice(0, steps.indexOf(step)), inferred]).pipe(
        Effect.mapError((error) =>
          error instanceof InvalidMigration
            ? new InvalidMigration({
                path: name,
                reason: `The query of this view fails. ${error.reason} Fix or drop the view on the target and adopt again, or select other objects with --table.`,
              })
            : error,
        ),
      );
      reasons.push(
        `View ${name} cannot be read after that, so change its query too.`,
      );
      break;
    }
    const [had, returns] = [live, state].map(
      (views) => views.find((t) => t.name === name)!.columns,
    );
    const types = new Map(returns);
    const wrong = had!.find(([column, type]) => types.get(column) !== type);
    if (wrong) {
      const [column, type] = wrong;
      const is = types.get(column);
      outdated.push(name);
      reasons.push(
        is
          ? `View ${name} returns ${column} as ${type}, but its query now gives ${is}.`
          : `View ${name} has a column ${column} that its query no longer returns.`,
      );
      fixes.push(sql.replace(/^CREATE /, "CREATE OR REPLACE "));
      base.push(inferred);
    } else if (JSON.stringify(had) === JSON.stringify(returns)) {
      saved.set(name, sql);
      base.push(inferred);
    } else base.push(step);
  }
  if (outdated.length)
    return yield* reject(
      outdated.join(", "),
      `ClickHouse keeps the columns that a view had when it was created. ${reasons.join(" ")} What they return can be wrong without an error. Run this on the target and adopt again, or select other objects with --table.\n${fixes.join("\n")}`,
    );
  return saved;
}, Effect.scoped);

const verifyDefinitions = Effect.fn("Adopt.verifyDefinitions")(function* (
  steps: Effect.Success<ReturnType<typeof readSteps>>,
  objects: Effect.Success<ReturnType<typeof inspect>>["objects"],
  external: Effect.Success<ReturnType<typeof externalSteps>>,
  live: ReadonlyMap<string, string>,
) {
  const tables = new Set(
    objects.filter((o) => hasIdentity(o.engine)).map((o) => o.name),
  );
  const readable = new Set([
    ...tables,
    ...objects.filter((o) => o.engine === "View").map((o) => o.name),
    ...external.map((e) => e.target),
  ]);
  const missing = (view: string, table: string) =>
    reject(
      view,
      "Include dependency --table " + table + " or exclude this view.",
    );
  // The validator would only say that these do not exist.
  for (const { name, engine, sql } of objects) {
    if (engine === "Dictionary") {
      const source = yield* dictionarySource(sql);
      if (source === undefined || tables.has(source)) continue;
      const found = external.some((e) => e.target === source)
        ? "an external table"
        : live.has(source)
          ? kindOf(live.get(source)!)
          : "not a visible table of this database";
      return yield* reject(
        name,
        found === "a table"
          ? `Include dependency --table ${source} or exclude this dictionary.`
          : `This dictionary reads ${source}, which is ${found}. Clickbox supports only a table that it manages. Select other objects with --table.`,
      );
    }
    for (const used of (yield* usedDictionaries(sql)).keys())
      if (
        live.get(used) === "Dictionary" &&
        !objects.some((o) => o.name === used)
      )
        return yield* reject(
          name,
          `Include dependency --table ${used} or exclude this ${isView(engine) || engine === storedView ? "view" : "table"}.`,
        );
  }
  // The validator needs the table of such a view to be there.
  for (const step of steps)
    if (step.kind === "view" && step.replaces && !tables.has(step.destination))
      return yield* missing(step.target, step.destination);
  // Adoption can describe replicated tables. Only recording them is refused.
  const views = yield* plainSteps(steps).pipe(
    Effect.flatMap(validateDeployment),
    Effect.mapError((error) => {
      if (!(error instanceof InvalidMigration)) return error;
      const step = steps.find((s) => s.path === error.path);
      return step
        ? reject(
            step.target,
            error.reason + " Select only supported objects with --table.",
          )
        : error;
    }),
  );
  for (const e of external)
    if (objects.some((o) => o.name === e.target))
      return yield* reject(e.target, "Cannot adopt an external table.");
  for (const [i, step] of steps.entries()) {
    const object = objects[i];
    if (!object || step.target !== object.name || !creates(step))
      return yield* reject(step.path, "Unexpected object in exported DDL.");
    for (const dep of views.ordinary.get(step.path)?.reads?.tables ?? [])
      if (!readable.has(dep)) return yield* missing(step.target, dep);
    const view = views.get(step.path);
    if (view)
      for (const dep of [...view.sources, view.destination])
        if (
          !tables.has(dep) &&
          !(
            view.sources.includes(dep) && external.some((e) => e.target === dep)
          )
        )
          return yield* missing(step.target, dep);
  }
  const { unmet } = views;
  if (unmet)
    return yield* reject(
      steps.find((s) => s.path === unmet.path)?.target ?? "adopt",
      unmet.reason + " Include that view with --table or exclude this one.",
    );
  if (steps.length !== objects.length)
    return yield* reject("adopt", "Incomplete schema export.");
  yield* atomicOnly(steps).pipe(
    Effect.andThen(needsUuids(steps)),
    Effect.andThen(checkReplacedTables(steps, objects)),
    Effect.mapError((error) => {
      const step =
        error instanceof InvalidMigration &&
        steps.find((s) => s.path === error.path);
      return step ? reject(step.target, error.reason) : error;
    }),
  );
});

const record = Effect.fn("Adopt.record")(function* (root: string) {
  const id = yield* projectId(root);
  const first = (yield* discover(root))[0];
  const file = first?.[0];
  if (
    !id ||
    !first ||
    first.length !== 1 ||
    !file ||
    !/^\d{14}_adopt\/migration\.sql$/.test(file)
  )
    return yield* reject(
      root,
      "Expected a generated baseline and project ID. Run migrate adopt first.",
    );
  const steps = yield* readSteps(root, [first]);
  const external = yield* externalSteps(root);
  const project = { steps, external };
  const recorded = recordBaseline(root, id, file, project);
  if (!(yield* isShared(project))) return yield* recorded;
  // What will never work goes first, because its message says what to change.
  const views = yield* validateDeployment(steps);
  return yield* onCluster({ ...project, views }, id, recorded);
});
const recordBaseline = Effect.fn("Adopt.recordBaseline")(function* (
  root: string,
  id: string,
  file: string,
  { steps, external }: Project,
) {
  const dir = file.split("/")[0]!;
  const names = steps.map((s) => s.target);
  const cluster = yield* ActiveCluster;
  const verify = Effect.gen(function* () {
    const unchanged = cluster ? yield* cluster.hold(dir, names) : Effect.void;
    const { objects, live } = yield* inspect(names);
    yield* checkReplaced(objects);
    for (const [i, step] of steps.entries()) {
      const obj = objects[i];
      if (!obj || obj.name !== step.target || obj.sql !== step.sql.trim())
        return yield* reject(
          step.target,
          "Live definition differs from the baseline. Review the target before adopting.\n- " +
            step.sql.trim() +
            "\n+ " +
            // Nothing has checked its query yet, which can hold a password.
            (obj?.engine === storedView
              ? "a materialized view that keeps its own rows, with another definition"
              : (obj?.sql ?? "missing")),
        );
    }
    yield* verifyDefinitions(steps, objects, external, live);
    if (external.length) yield* drift([], root);
    return { objects, unchanged };
  });
  let verified = yield* verify;
  if (cluster) yield* cluster.advise(steps, []);
  return yield* Effect.gen(function* () {
    const journal = yield* MigrationJournal;
    const history = withoutCopies(yield* journal.read);
    if (history.length) {
      yield* Effect.fromResult(plan(steps, history));
      if (history.length !== 1 || history[0]?.phase !== "adopted")
        return yield* reject(
          dir,
          "Target already has migration history. Use migrate status.",
        );
      if (!cluster) yield* adviseReplicas({ project: true });
    } else {
      if (!cluster) yield* checkReplicas({ project: true });
      yield* journal.prepare;
      // A journal in this database moves the end of the DDL log when it is created.
      if ((yield* Effect.result(verified.unchanged))._tag === "Failure") {
        verified = yield* verify;
        yield* verified.unchanged;
      }
      yield* journal
        .append({
          path: dir,
          digest: steps[0]!.digest,
          phase: "adopted",
          table_ids: tableIds(verified.objects),
          attempt: crypto.randomUUID(),
        })
        .pipe(
          Effect.mapError((error) =>
            cluster && error._tag === "DatabaseError"
              ? reject(
                  dir,
                  `Not every replica confirmed the baseline in the history, so it may be there or still arrive. Check the replicas of the journal, then run migrate adopt --apply again. It reads the whole history first, and records the baseline only if it is not there. ${error.message}`,
                )
              : error,
          ),
        );
    }
    return {
      baseline: file,
      objects: names,
      recorded: true,
    };
  }).pipe(Effect.provide(MigrationJournal.clickhouse(id)));
});

export const adopt = (
  root: string,
  apply: boolean,
  selected: readonly string[],
) => (apply ? record(root) : Effect.scoped(capture(root, selected)));

export const pullExternal = Effect.fn("Schema.pullExternal")(function* (
  root: string,
  names: string[],
  confirm?: string,
) {
  if (!names.length)
    return yield* reject("external", "Select at least one --table.");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.resolve(root, "..", "external");
  const managed = (yield* fs.exists(root)) ? yield* load(root) : [];
  const { objects } = yield* inspect(names);
  const snapshots = [];
  for (const obj of objects) {
    if (
      !hasIdentity(obj.engine) ||
      obj.engine === storedView ||
      managed.some((s) => s.target === obj.name)
    )
      return yield* reject(obj.name, "Select an unmanaged source table.");
    const file = path.join(dir, obj.name + ".sql");
    const old = (yield* fs.exists(file))
      ? yield* fs.readFileString(file)
      : undefined;
    snapshots.push({ file, old, sql: obj.sql + "\n" });
  }
  const steps = yield* Effect.scoped(parseChanges(objects.map((o) => o.sql)));
  yield* refuseExternal(steps).pipe(
    nameFaults(
      "migration.sql",
      objects.map((o) => o.name),
    ),
  );
  yield* validateDeployment(steps);
  const changed = snapshots.filter((s) => s.old !== s.sql);
  const token = hash(snapshots).slice(0, 20);
  if (changed.some((s) => s.old !== undefined) && confirm !== token)
    return yield* reject(
      dir,
      "Review external changes. Confirm replacement with --confirm " + token,
    );
  yield* fs.makeDirectory(dir, { recursive: true });
  for (const change of changed)
    yield* fs.writeFileString(change.file, change.sql, {
      flag: change.old === undefined ? "wx" : "w",
    });
  return { files: changed.map((s) => s.file) };
});
