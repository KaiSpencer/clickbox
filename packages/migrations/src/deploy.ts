import {
  DefinitionText,
  definitionText,
  parseExact,
} from "@clickbox/core/exact";
import {
  createLogged,
  createRejected,
  exchangeRejected,
  granted,
  tableExists,
  insertOutcome,
  terminal,
} from "./attempt.ts";
import { editorTokens } from "@clickbox/core/lexer";
import { parseSql } from "@clickbox/core/parser";
import * as Schema from "effect/Schema";
import { Database } from "@clickbox/core";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import {
  drift,
  tableIds,
  fault,
  hash,
  inspectAgainst,
  openReplay,
  expectedFrom,
  recordedIdentities,
  asShown,
  differences,
  liveDifferences,
} from "./schema.ts";
import { definedViews, ordinaryParts, replacedBy } from "./definition.ts";
import { driftNote } from "./view-security.ts";
import { checkDefiners } from "./view-rights.ts";
import {
  checkReplacingViews,
  checkReplacedTables,
  destinationView,
  mentions,
  namesTarget,
  readable,
  replacingViews,
  viewRows,
} from "./live-views.ts";
import {
  altersInPlace,
  changesParts,
  classify,
  rebuildsIn,
  type Reviewed,
  singleSteps,
  mayReplace,
} from "./model.ts";
import {
  internalTable,
  sameStored,
  storedDrop,
  storedGone,
  type StoredDrop,
} from "./stored-drops.ts";
import { keepsFailing, partsState } from "./projection-parts.ts";
import { validateDeployment, viewDefiner } from "./validate.ts";
import {
  clashes,
  declaredColumns,
  membership,
  queryReads,
  trigger,
  type TableFunction,
} from "./facts.ts";
import { approval } from "./generate.ts";
import { InvalidMigration } from "./changes.ts";
import {
  ActiveCluster,
  byHand,
  lookAgain,
  type Cluster,
  onCluster,
  readHistory,
  waitedForAll,
} from "./cluster.ts";
import { notCleaned } from "./leftovers.ts";
import {
  externalSteps,
  load,
  projectId,
  type MigrationSteps,
} from "./source.ts";
import { awaitsRepair, checkKeptViews } from "./target-views.ts";
import { MigrationJournal, recordsTables, targetIdentity } from "./journal.ts";
import {
  pinned,
  plan,
  UnresolvedAttempt,
  withoutRejections,
  type Event,
} from "./plan.ts";
import * as Result from "effect/Result";
import {
  createdBy,
  creates,
  objectOf,
  storedView,
  type ObjectKind,
} from "./objects.ts";

// The stored UUID, all zeros in a database without table UUIDs.
export const tableUuid = Effect.fn("Migration.tableUuid")(function* (
  name: string,
) {
  const db = yield* Database;
  const [row] = yield* db.rows(
    "SELECT toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name={name:String}",
    { name },
  );
  return row &&
    typeof row === "object" &&
    "uuid" in row &&
    typeof row.uuid === "string"
    ? row.uuid
    : undefined;
});
// Other statements that are never sent only name indexes and projections. The comparison
// with the recorded schema covers those.
const dropsObject = ({ kind }: MigrationSteps[number]) =>
  /^drop(Table|View|Dictionary|Column)$/.test(kind);
// Without this grant an existing table or column looks absent.
const canSeeDrop = Effect.fn("Migration.canSeeDrop")(function* (
  step: MigrationSteps[number],
) {
  if (!dropsObject(step)) return;
  const db = yield* Database;
  const grant =
    (step.kind === "dropColumn" ? "SHOW COLUMNS" : "SHOW TABLES") +
    " ON " +
    step.target;
  if (!granted(yield* db.rows("CHECK GRANT " + grant)))
    return yield* fault(
      step.path,
      "Cannot check that there is nothing to drop. This statement did not run. Missing grant " +
        grant,
    );
});
// DROP … IF EXISTS of something that no earlier migration has is never sent, so
// it cannot remove what someone else created. Refuse it if there is one.
export const provenAbsent = Effect.fn("Migration.provenAbsent")(function* (
  step: MigrationSteps[number],
) {
  if (!dropsObject(step)) return;
  yield* canSeeDrop(step);
  const db = yield* Database;
  const column = step.kind === "dropColumn" ? step.column : undefined;
  const found = yield* db.rows(
    column === undefined
      ? "SELECT 1 FROM system.tables WHERE database=currentDatabase() AND name={table:String}"
      : "SELECT 1 FROM system.columns WHERE database=currentDatabase() AND table={table:String} AND (name={column:String} OR startsWith(name,concat({column:String},'.'))) LIMIT 1",
    { table: step.target, ...(column !== undefined && { column }) },
  );
  if (
    found.length ||
    (column === undefined && (yield* tableExists(step.target)))
  )
    return yield* fault(
      step.path,
      (column === undefined ? step.target : step.target + "." + column) +
        " exists, but no migration created it. This statement did not run. Review ownership before applying.",
    );
});
// On other engines DDL runs across replicas. createAbsent has the same rule.
const provesAbsence = Effect.gen(function* () {
  const rows = yield* (yield* Database).rows(
    "SELECT engine FROM system.databases WHERE name=currentDatabase()",
  );
  return Schema.is(
    Schema.Tuple([
      Schema.Struct({ engine: Schema.Literals(["Atomic", "Ordinary"]) }),
    ]),
  )(rows);
});
// Whether a refused CREATE VIEW or CREATE DICTIONARY left nothing behind.
export const nothingCreated = (
  step: MigrationSteps[number],
  replaced: string | undefined,
) =>
  !creates(step, "view", "dictionary") || replaced
    ? Effect.succeed(true)
    : tableExists(step.target).pipe(
        Effect.map((exists) => !exists),
        Effect.orElseSucceed(() => false),
      );
// What has a name on the target.
const namedNow = Effect.fn("Migration.namedNow")(function* (name: string) {
  return yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        engine: Schema.String,
        uuid: Schema.String,
        sql: DefinitionText,
      }),
    ),
  )(
    yield* (yield* Database).rows(
      `SELECT engine, toString(uuid) AS uuid, ${definitionText("create_table_query")} AS sql FROM system.tables WHERE database=currentDatabase() AND name={name:String}`,
      { name },
    ),
  );
});
// DROP VIEW deletes the rows of a materialized view without a TO table. A view
// with another one can only have the name because somebody replaced it.
const writesElsewhere = Effect.fn("Migration.writesElsewhere")(function* (
  path: string,
  name: string,
  sql: string,
) {
  const ast = yield* Effect.option(parseSql(sql));
  if (ast._tag === "None" || !namesTarget(ast.value))
    return yield* fault(
      path,
      ast._tag === "None"
        ? `Cannot read whether ${name} writes to a TO table. Without one, dropping it would delete its rows. Grant SHOW TABLES and SHOW COLUMNS on it, then review the change again.`
        : `${name} is not the view from your migrations, because it has no TO table and keeps rows of its own. Dropping it would delete them. Find out who created it.`,
    );
});
// CREATE OR REPLACE VIEW deletes whatever has the name, even a table with its
// rows, IF NOT EXISTS keeps it, and DROP VIEW also deletes a materialized view
// with its rows. Call this right before the statement, with the UUID of the view
// that it may replace or drop, or none if nothing may have the name. A drop can
// also be of a materialized view. Any other statement creates something new.
export const asPlanned = Effect.fn("Migration.asPlanned")(function* (
  step: Extract<
    MigrationSteps[number],
    {
      kind:
        | "ordinaryView"
        | "dropView"
        | "create"
        | "view"
        | "storedView"
        | "dictionary"
        | "dropDictionary";
    }
  >,
  expected: string | undefined,
  engine: "View" | "MaterializedView" | "Dictionary" = "View",
  // The approval to delete the rows of this view with it.
  stored?: StoredDrop,
) {
  const db = yield* Database;
  const { target } = step;
  const grant = "SHOW TABLES ON " + target;
  if (!granted(yield* db.rows("CHECK GRANT " + grant)))
    return yield* fault(
      step.path,
      `Cannot check what already has the name ${target}. Missing grant ${grant}.`,
    );
  const found = yield* namedNow(target);
  const drops = step.kind === "dropView" || step.kind === "dropDictionary";
  // Nothing recorded which dictionary the migration created.
  if (step.kind === "dropDictionary" && expected === undefined)
    return yield* fault(
      step.path,
      `Cannot tell whether ${target} is the dictionary that was planned. Review migrate plan again.`,
    );
  const none = !drops && expected === undefined;
  if (
    none
      ? found.length || (yield* tableExists(target))
      : found[0]?.engine !== engine ||
        (expected !== undefined && found[0].uuid !== expected)
  )
    return yield* fault(
      step.path,
      (none
        ? target + " exists, but no migration created it"
        : `${target} is not the ${engine === "Dictionary" ? "dictionary" : "view"} that was planned`) +
        (mayReplace(step)
          ? engine === "View"
            ? ", and CREATE OR REPLACE VIEW would delete it."
            : ", and CREATE OR REPLACE DICTIONARY would replace another dictionary."
          : ".") +
        " Review the change again.",
    );
  if (step.kind === "dropView" && engine === "MaterializedView")
    if (stored && found[0]!.uuid === stored.view)
      yield* sameStored(step.path, stored);
    else yield* writesElsewhere(step.path, target, found[0]!.sql);
});
// ClickHouse refuses to replace a table or a view with a dictionary.
const lateEffect = (step: MigrationSteps[number]) =>
  step.kind === "dictionary"
    ? "replace the dictionary with this name"
    : "delete whatever has this name";
export const createdIdentity = Effect.fn("Migration.createdIdentity")(
  function* (name: string) {
    const uuid = yield* tableUuid(name);
    if (!uuid)
      return yield* fault(
        name,
        "Cannot read the newly created table identity.",
      );
    return uuid;
  },
);
// The UUID of the new table of a rebuild, or none if it is not empty. `restart`
// can drop the table with this UUID, so it must not be one that somebody else
// filled and gave this name. One query, so that both are about the same table.
export const emptyIdentity = Effect.fn("Migration.emptyIdentity")(function* (
  name: string,
) {
  const [found] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ uuid: Schema.String })),
  )(
    yield* (yield* Database).rows(
      "SELECT toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND name={name:String} AND total_rows=0 AND uuid!='00000000-0000-0000-0000-000000000000'",
      { name },
    ),
  );
  return found?.uuid;
});
// The same after the CREATE of a rebuild, if this table also has the definition
// from the migration. Without a UUID, it can be another table.
export const ownIdentity = Effect.fn("Migration.ownIdentity")(function* (
  root: string,
  steps: MigrationSteps,
  path: string,
) {
  const index = steps.findIndex((s) => s.path === path);
  const name = steps[index]!.target;
  const { expected, actual, identities } = yield* drift(
    steps.slice(0, index + 1),
    root,
  );
  const uuid = yield* emptyIdentity(name);
  const only = (tables: readonly (typeof actual)[number][]) =>
    tables.filter((t) => t.name === name);
  return !(yield* liveDifferences(only(expected), only(actual))).length &&
    identities.get(name) === uuid
    ? uuid
    : undefined;
});
// What CREATE VIEW left under its name. IF NOT EXISTS also succeeds over a table
// that somebody created after the last check, and later statements would then
// take that table for the view and could delete it.
export const createdUuid = Effect.fn("Migration.createdUuid")(function* (
  path: string,
  name: string,
  engine: "View" | "MaterializedView" | "Dictionary",
  // The statement, if it decides who runs an ordinary view.
  sql?: string,
) {
  const [found] = yield* namedNow(name);
  if (found?.engine !== engine)
    return yield* fault(
      path,
      `${name} is not ${{ View: "an ordinary view", MaterializedView: "a materialized view", Dictionary: "a dictionary" }[engine]} after this statement, so somebody else created or replaced it at the same time. No later statement was sent. Inspect schema diff.`,
    );
  if (sql !== undefined) {
    const [wanted, runs] = yield* Effect.forEach([sql, found.sql], (text) =>
      Effect.map(ordinaryParts(text), (parts) => parts?.runs),
    );
    if (wanted !== runs)
      return yield* fault(
        path,
        `ClickHouse created ${name} with ${runs ?? "a definition in which Clickbox cannot read who runs it"} instead of ${wanted}. A setting of the server or somebody else did that. No later statement was sent. Inspect schema diff.`,
      );
  }
  return found.uuid;
});
export const tableIdentity = (name: string) =>
  Effect.flatMap(tableUuid(name), (uuid) => provenIdentity(name, uuid));
export const provenIdentity = Effect.fn("Migration.provenIdentity")(function* (
  name: string,
  uuid: string | undefined,
) {
  if (!uuid || /^0[-0]+$/.test(uuid))
    return yield* fault(
      name,
      "Cannot prove table identity. A database with nonzero table UUIDs is required.",
    );
  return uuid;
});

const rewriteCounts = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({
      declared: Schema.Number,
      stale: Schema.Number,
      running: Schema.Number,
      failed: Schema.Number,
      active: Schema.Number,
    }),
  ]),
);
// Parts record the type they store, so completion is visible without the
// original response or a log entry. The declared type changes immediately.
export const rewriteState = Effect.fn("Migration.rewriteState")(function* (
  table: string,
  column: string,
  type: string,
  attempt: string,
) {
  const db = yield* Database;
  const [row] = yield* rewriteCounts(
    yield* db.rows(
      `SELECT
        (SELECT toUInt32(count()) FROM system.columns WHERE database=currentDatabase() AND table={table:String} AND name={column:String} AND type={type:String}) AS declared,
        (SELECT toUInt32(count()) FROM system.parts_columns WHERE database=currentDatabase() AND table={table:String} AND column={column:String} AND active AND type!={type:String}) AS stale,
        (SELECT toUInt32(count()) FROM system.mutations WHERE database=currentDatabase() AND table={table:String} AND NOT is_done) AS running,
        (SELECT toUInt32(count()) FROM system.mutations WHERE database=currentDatabase() AND table={table:String} AND latest_fail_reason!='') AS failed,
        (SELECT toUInt32(count()) FROM system.processes WHERE query_id={attempt:String}) AS active`,
      { table, column, type, attempt },
    ),
  );
  return row.failed
    ? "failed"
    : row.running || row.active
      ? "running"
      : row.declared && !row.stale
        ? "done"
        : "absent";
});

// A synchronous rewrite sends nothing until it ends, so a proxy or the
// client's own timeout can drop the connection while the server continues.
export const awaitRewrite = Effect.fn("Migration.awaitRewrite")(function* (
  table: string,
  column: string,
  type: string,
  attempt: string,
  interval = 5000,
) {
  yield* Console.error(
    "Connection lost during the rewrite of " +
      table +
      "." +
      column +
      ". Waiting for the server to finish it.",
  );
  let idle = 0;
  let errors = 0;
  while (idle < 3 && errors < 3) {
    yield* Effect.sleep(interval);
    const state = yield* Effect.result(
      rewriteState(table, column, type, attempt),
    );
    if (state._tag === "Failure") {
      errors++;
      continue;
    }
    errors = 0;
    if (state.success === "done") return true;
    if (state.success === "failed") return false;
    idle = state.success === "running" ? 0 : idle + 1;
  }
  return false;
});

const proxy = Schema.is(
  Schema.Struct({
    storage: Schema.Struct({
      engine: Schema.Struct({
        name: Schema.Literals(["Buffer", "Distributed", "Merge"]),
        arguments: Schema.Struct({ children: Schema.Array(Schema.Unknown) }),
      }),
    }),
  }),
);
const text = (node: unknown) =>
  Schema.is(Schema.Struct({ value: Schema.Struct({ value: Schema.String }) }))(
    node,
  )
    ? node.value.value
    : Schema.is(Schema.Struct({ name: Schema.String }))(node) &&
        !("arguments" in node)
      ? node.name
      : undefined;
const isFunction = Schema.is(
  Schema.Struct({ type: Schema.Literal("Function"), name: Schema.String }),
);
const databaseOrTables =
  /^(currentDatabase|merge|view|numbers|loop|remote(Secure)?|cluster(AllReplicas)?|mergeTree\w+)$/i;
const pattern = (node: unknown) =>
  Schema.is(
    Schema.Struct({
      name: Schema.String,
      arguments: Schema.Struct({ children: Schema.Tuple([Schema.Unknown]) }),
    }),
  )(node) && node.name.toUpperCase() === "REGEXP"
    ? text(node.arguments.children[0])
    : undefined;
// ClickHouse uses RE2, and JavaScript gives some of its syntax another meaning
// without an error: [[:digit:]], [^]x], [\d-a], \pN, \z, {01}. Use JavaScript
// only for plain syntax that both read the same way, and for ASCII names,
// because they count other characters differently.
const plainPattern =
  /^(?:[\w\-.^$|*+?,)]|\{(?:0|[1-9]\d{0,2})(?:,(?:0|[1-9]\d{0,2})?)?\}|\((?:\?:|(?!\?))|\\[dDwW.$_-]|\[\^?-?(?:\w-\w|[\w.]|\\[dw])+-?\])*$/;
// Whether an object uses a table. "unclear" if its definition does not tell.
type Use = boolean | "unclear";
const either = (uses: readonly Use[]): Use =>
  uses.includes(true) || (uses.includes("unclear") && "unclear");
const both = (a: Use, b: Use): Use =>
  a && b && (a === true && b === true ? true : "unclear");
// An empty database name means the one the reader is connected to, wherever the
// view is stored.
const names = (name: string | undefined, database: string): Use =>
  name ? name === database : "unclear";
function matches(expression: string | undefined, value: string): Use {
  if (
    expression === undefined ||
    !plainPattern.test(expression) ||
    /[^ -~]/.test(value)
  )
    return "unclear";
  try {
    return new RegExp(expression).test(value);
  } catch {
    return "unclear";
  }
}
const qualified = (name: string, home: string) =>
  name.includes(".") ? name : home + "." + name;
const merges = (args: readonly unknown[], database: string, table: string) => {
  const name = text(args[0]);
  return both(
    name === undefined
      ? matches(pattern(args[0]), database)
      : names(name, database),
    matches(text(args[1]), table),
  );
};
// Whether a function reads a local table or its definition.
function functionReads(
  { name, arguments: args }: TableFunction,
  home: string,
  database: string,
  table: string,
): Use {
  if (/^merge$/i.test(name))
    return args.length === 1
      ? home === database && matches(text(args[0]), table)
      : merges(args, database, table);
  // The host, user and password are optional and come first.
  if (/^hasColumnInTable$/i.test(name)) {
    const [db, target] = args.slice(-3).map(text);
    return both(
      names(db, database),
      target === undefined ? "unclear" : target === table,
    );
  }
  if (!/^(remote|cluster|loop$|mergeTree)/i.test(name)) return false;
  // These start with an address or a cluster name.
  const rest = /^(remote|cluster)/i.test(name) ? args.slice(1) : args;
  // An expression or an alias can give the table, such as concat('ev', 'ents').
  const [first, second] = rest;
  if (
    rest.length > 1 &&
    text(second) === undefined &&
    names(text(first), database)
  )
    return "unclear";
  // The first argument of the others can also give the database and the table,
  // or be another table function, which has its own entry.
  if (
    !/^mergeTree/i.test(name) &&
    text(first) === undefined &&
    !(isFunction(first) && databaseOrTables.test(first.name))
  )
    return "unclear";
  // The user and password can follow, and may look like a table.
  return either(
    rest.map((arg, i) => {
      const whole = text(arg) === database + "." + table;
      const use =
        whole || (text(arg) === table && names(text(rest[i - 1]), database));
      return use && i > (whole ? 0 : 1) ? "unclear" : use;
    }),
  );
}
// Says why a view may fail or change once a table has the new columns.
export function additionBreaks(
  ast: unknown,
  home: string,
  database: string,
  table: string,
  columns: readonly string[],
) {
  const read = queryReads(ast);
  // The database name can contain dots, so compare whole names.
  const named = (list: ReadonlySet<string>) =>
    [...list].some((n) => qualified(n, home) === database + "." + table);
  const functions = (list: ReadonlySet<TableFunction>) =>
    [...list].some((f) => functionReads(f, home, database, table));
  if (named(read.tables) || functions(read.functions)) {
    const clash = columns.find((c) => clashes(read, c));
    if (clash) return "reads " + table + " and already uses the name " + clash;
  }
  return named(read.width) || functions(read.functionWidth)
    ? "needs " + table + " to keep its number of columns"
    : undefined;
}
const identifierNode = Schema.is(
  Schema.Struct({
    type: Schema.Literals(["Identifier", "TableIdentifier"]),
    name: Schema.String,
  }),
);
const isSelect = Schema.is(
  Schema.Struct({ type: Schema.Literal("SelectQuery") }),
);
const aliased = Schema.is(Schema.Struct({ alias: Schema.String }));
// Whether a query calls something by a name, leaving out the queries in it.
const calls = (value: unknown, name: string): boolean =>
  !!value &&
  typeof value === "object" &&
  !isSelect(value) &&
  ((aliased(value) && value.alias === name) ||
    (identifierNode(value) &&
      value.type === "TableIdentifier" &&
      value.name.split(".").at(-1) === name) ||
    Object.values(value).some((item) => calls(item, name)));
// Whether IN db.t can only mean a table. It is a column if the query, or one
// around it, calls something db. A tuple of that name is not noticed.
const inTable = (value: unknown, database: string, table: string): boolean => {
  if (!value || typeof value !== "object") return false;
  if (
    isSelect(value) &&
    Object.values(value).some((item) => calls(item, database))
  )
    return false;
  if (isFunction(value) && membership.test(value.name)) {
    const right = tableFunction(value) && value.arguments?.children?.[1];
    if (identifierNode(right) && right.name === database + "." + table)
      return true;
  }
  return Object.values(value).some((item) => inTable(item, database, table));
};
// ClickHouse records no edge for a view, Buffer, Distributed or Merge table.
// Read the sources from each definition, by name in the object's database.
export const reads = (
  ast: unknown,
  home: string,
  database: string,
  table: string,
) => readsTable(ast, home, database, table) !== false;
function readsTable(
  ast: unknown,
  home: string,
  database: string,
  table: string,
): Use {
  const name = database + "." + table;
  const read = queryReads(ast);
  const used = either([
    ...[...read.tables].map((n) => qualified(n, home) === name),
    // A name after IN can also be a column.
    ...[...read.members].map(
      (n) =>
        qualified(n, home) === name &&
        (inTable(ast, database, table) || "unclear"),
    ),
    ...[...read.functions].map((f) => functionReads(f, home, database, table)),
  ]);
  if (used || !proxy(ast)) return used;
  const engine = ast.storage.engine.name;
  const args = ast.storage.engine.arguments.children;
  if (engine === "Merge") return merges(args, database, table);
  const [source, target] = engine === "Buffer" ? args : args.slice(1);
  return both(
    names(text(source), database),
    text(target) === undefined ? "unclear" : text(target) === table,
  );
}
// Whether an address certainly means this server.
const ownAddress = (address: string | undefined) =>
  /^(localhost|127\.0\.0\.1)(:(9000|9440))?$/i.test(address ?? "");
const ownPort = Schema.is(
  Schema.Struct({
    value: Schema.Struct({ value: Schema.Literals([9000, 9440]) }),
  }),
);
// Leaves out what may not be the table: a function that may read another
// server, and `db.t` quoted as one name, which can be a column or a table with a
// dot in its name. The parser gives db.t two parts.
function certain(value: unknown, name: string): unknown {
  if (Array.isArray(value)) return value.map((item) => certain(item, name));
  if (!value || typeof value !== "object") return value;
  if (identifierNode(value) && value.name === name && !("name_parts" in value))
    return undefined;
  if (isFunction(value) && tableFunction(value)) {
    const args = value.arguments?.children ?? [];
    if (
      /^cluster/i.test(value.name) ||
      ((/^remote/i.test(value.name) ||
        (/^hasColumnInTable$/i.test(value.name) && args.length > 3)) &&
        !ownAddress(text(args[0])))
    )
      return undefined;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, certain(item, name)]),
  );
}
// The same as readsTable(), but true only for a certain use.
const readsHere = (
  ast: unknown,
  home: string,
  database: string,
  table: string,
): Use => {
  const used = readsTable(ast, home, database, table);
  return used === true &&
    readsTable(certain(ast, database + "." + table), home, database, table) !==
      true
    ? "unclear"
    : used;
};

// The HTTP client puts query parameters in the URL. Keep large sets in
// the SQL body. Hex literals cannot introduce SQL syntax, even for live names.
function nameFilter(names: Iterable<string>) {
  const values = Array.from(
    names,
    (name) => "'" + Buffer.from(name).toString("hex").toUpperCase() + "'",
  );
  return values.length ? "hex(name) IN (" + values.join(",") + ")" : "0";
}

// A name can contain dots, so keep it apart from its database.
const located = (database: string, name: string) =>
  JSON.stringify([database, name]);
const liveViews = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      db: Schema.String,
      local: Schema.String,
      name: Schema.String,
      uuid: Schema.String,
      sql: DefinitionText,
      // The tables whose inserts run the view.
      sources: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    }),
  ),
);
const identifier = (token: { text: string } | undefined) =>
  (token?.text ?? "")
    .replace(/^(["`])([^]*)\1$/, "$2")
    .replace(/\\([^])/g, "$1");
// Where a view writes, from CREATE MATERIALIZED VIEW db.v [TO db.t]. Without a
// TO table, ClickHouse makes one with a name of its own.
const liveDestination = Effect.fn("Migration.liveDestination")(function* (
  view: Effect.Success<ReturnType<typeof liveViews>>[number],
) {
  const tokens = yield* editorTokens(view.sql).pipe(
    Effect.mapError(() =>
      fault(
        view.db + "." + view.name,
        "Cannot inspect live view dependencies.",
      ),
    ),
  );
  const name = (i: number) => identifier(tokens[i]);
  const dotted = (i: number) => tokens[i + 1]?.text === ".";
  const end = dotted(3) ? 6 : 4;
  if (tokens[end]?.word && tokens[end].text === "TO")
    return dotted(end + 1)
      ? located(name(end + 1), name(end + 3))
      : located(view.db, name(end + 1));
  return located(
    view.db,
    /^[0-]*$/.test(view.uuid)
      ? ".inner." + view.name
      : ".inner_id." + view.uuid,
  );
});
// Replay knows no unmanaged views. One that reads what a managed view writes,
// and leads back to its source, makes every insert there fail.
const liveCycles = Effect.fn("Migration.liveCycles")(function* (
  pending: MigrationSteps,
  managed: readonly { name: string; engine: string }[],
) {
  if (
    !pending.some(
      (s) => creates(s, "materialized view") || s.kind === "modifyQuery",
    )
  )
    return;
  const db = yield* Database;
  // The server records the table that runs each incremental view. It does not
  // list joined tables or refreshable views there.
  const live = yield* readable(
    Effect.flatMap(
      db.rows(
        `SELECT v.database AS db, currentDatabase() AS local, v.name AS name, toString(v.uuid) AS uuid, ${definitionText("v.create_table_query")} AS sql, groupArray((e.database, e.name)) AS sources
      FROM system.tables AS v INNER JOIN (
        SELECT database, name, arrayJoin(arrayZip(dependencies_database, dependencies_table)) AS view FROM system.tables WHERE notEmpty(dependencies_table)
      ) AS e ON e.view.1 = v.database AND e.view.2 = v.name
      WHERE v.engine = 'MaterializedView' GROUP BY ALL`,
      ),
      liveViews,
    ),
  );
  const names = new Set(
    managed
      .filter((t) => objectOf(t.engine) === "materialized view")
      .map((t) => t.name),
  );
  const home = live[0]?.local;
  if (home === undefined) return;
  type Edge = {
    readonly name: string;
    readonly managed: boolean;
    readonly sources: readonly string[];
    readonly destination: string;
  };
  const others: Edge[] = [];
  const own = new Map<string, Edge>();
  const existing = new Map<string, string>();
  for (const view of live) {
    const mine = view.db === home && names.has(view.name);
    const destination = yield* liveDestination(view);
    const found = {
      name: view.db + "." + view.name,
      managed: mine,
      sources: view.sources.map(([database, name]) => located(database, name)),
      destination,
    };
    if (!mine) others.push(found);
    else {
      own.set(view.name, found);
      existing.set(view.name, JSON.parse(destination)[1]);
    }
  }
  if (!others.length) return;
  for (const step of yield* definedViews(pending, existing)) {
    if (step.kind === "dropView") own.delete(step.target);
    if (step.kind === "renameTable") {
      const from = located(home, step.target);
      const renamed = (table: string) =>
        table === from ? located(home, step.to) : table;
      for (const [name, view] of own)
        own.set(name, {
          ...view,
          sources: view.sources.map(renamed),
          destination: renamed(view.destination),
        });
    }
    if (!creates(step, "materialized view")) continue;
    // An insert does not run a view with REFRESH. A view without a TO table leads
    // nowhere, because ClickHouse runs no view that reads from it.
    if (step.kind === "storedView" || step.refresh) {
      own.delete(step.target);
      continue;
    }
    const ast: { select?: unknown } = yield* parseSql(step.sql);
    const source = trigger(ast.select);
    if (!source) continue;
    const start = located(home, source);
    const destination = located(home, step.destination);
    own.set(step.target, {
      name: step.target,
      managed: true,
      sources: [start],
      destination,
    });
    // Every table that an insert into the TO table reaches, and the first
    // unmanaged view on the way. Managed views come first, because replay
    // already checks the paths that need no other.
    const all = [...own.values(), ...others];
    const reached = new Map<string, string | undefined>([
      [destination, undefined],
    ]);
    for (const [table, through] of reached)
      for (const view of all)
        if (view.sources.includes(table) && !reached.has(view.destination))
          reached.set(
            view.destination,
            through ?? (view.managed ? undefined : view.name),
          );
    const through = reached.get(start);
    if (through !== undefined)
      return yield* fault(
        step.path,
        `View ${step.target} would lead back to its own source table through ${through}, which Clickbox does not manage. Every insert into ${source} would fail. Review and remove dependent objects first.`,
      );
  }
});

// Engines that keep their own rows or read another system. Only an expression
// in their definition can use a table, as in a TTL or a constraint.
const separate = String.raw`^(\w*MergeTree|Memory|Log|TinyLog|StripeLog|Null|Set|Join|EmbeddedRocksDB|KeeperMap|GenerateRandom|Kafka|RabbitMQ|NATS|FileLog|File|URL|S3|S3Queue|GCS|OSS|COSN|HDFS|AzureBlobStorage|AzureQueue|Iceberg\w*|DeltaLake\w*|Hudi|PostgreSQL|MySQL|MongoDB|Redis|SQLite)$`;
const separateEngine = new RegExp(separate);
// What such an expression contains, to skip the definitions without one. The
// server itself lists a table after IN. An empty definition is hidden.
const expressions = "(?i)^$|select|hasColumnInTable";
const sqlPattern = (value: string) =>
  "'" + value.replaceAll("\\", "\\\\") + "'";
const alias = Schema.is(
  Schema.Struct({
    storage: Schema.Struct({
      engine: Schema.Struct({
        name: Schema.Literal("Alias"),
        arguments: Schema.Struct({ children: Schema.Array(Schema.Unknown) }),
      }),
    }),
  }),
);
// Table functions that reads() understands, and those that cannot name a table of
// this server. They make rows, or read files, another system or a dictionary,
// which has a definition of its own.
const knownFunction =
  /^(merge|view|loop|remote(Secure)?|cluster(AllReplicas)?|mergeTree(Index|Projection|TextIndex|CodecBlockCounts|AnalyzeIndexes)|values|SQLStandardValues|null|numbers(_mt)?|zeros(_mt)?|primes|generate_?series|generateRandom|fuzzJSON|fuzzQuery|format|input|dictionary|executable|filesystem|(file|url|s3|hdfs|azureBlobStorage)(Cluster)?|gcs|oss|cosn|(deltaLake|hudi|iceberg|paimon)\w*|hive|mysql|postgresql|mongodb|redis|sqlite|odbc|jdbc|bigquery|ytsaurus|arrowflight)$/i;
const equality = Schema.is(
  Schema.Struct({
    type: Schema.Literal("Function"),
    name: Schema.Literal("equals"),
  }),
);
const tableFunction = Schema.is(
  Schema.Struct({
    name: Schema.String,
    arguments: Schema.optional(
      Schema.Struct({
        children: Schema.optional(Schema.Array(Schema.Unknown)),
      }),
    ),
  }),
);
// Whether a definition has a table function whose tables nobody can tell.
function readsUnknown(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => {
    if (
      (key === "table_function" || key === "as_table_function") &&
      tableFunction(item)
    ) {
      const args = item.arguments?.children ?? [];
      // A view with parameters looks like v(a = 1). It is checked by itself.
      const view = args.length > 0 && args.every((a: unknown) => equality(a));
      if (!knownFunction.test(item.name) && !view) return true;
    }
    return readsUnknown(item);
  });
}
// Dictionary sources that read another system.
const otherSource =
  /^(cassandra|executable|executable_pool|file|http|jdbc|mongodb|mysql|null|odbc|postgresql|redis|yamlregexptree|ytsaurus)$/i;
const functionTable = Schema.is(
  Schema.Struct({ as_table_function: Schema.Unknown }),
);
const dictionary = Schema.is(
  Schema.Struct({
    dictionary: Schema.Struct({
      source: Schema.Struct({
        name: Schema.String,
        elements: Schema.Struct({
          children: Schema.Array(
            Schema.Struct({ first: Schema.String, second: Schema.Unknown }),
          ),
        }),
      }),
    }),
  }),
);
// The tables of a window view, which the parser does not know. The server
// stores the database of each. After IN or ARRAY JOIN, it can be a column.
const windowTables = (sql: string) =>
  editorTokens(sql).pipe(
    Effect.map((tokens) => {
      let list = false;
      const outer: boolean[] = [];
      return tokens.flatMap((t, i) => {
        const word = t.word ? t.text.toUpperCase() : t.text;
        const starts =
          /^(FROM|TO)$/.test(word) ||
          (word === "JOIN" && tokens[i - 1]?.text.toUpperCase() !== "ARRAY");
        if (word === "(") outer.push(list);
        if (word === ")") list = outer.pop() ?? false;
        if (starts) list = true;
        // An alias does not end the list of tables, but another clause does.
        else if (/^(JOIN|ON|USING|PREWHERE|WHERE|GROUP|SELECT|\()$/.test(word))
          list = false;
        return (starts || (list && word === ",")) && tokens[i + 2]?.text === "."
          ? [identifier(tokens[i + 1]) + "." + identifier(tokens[i + 3])]
          : [];
      });
    }),
    Effect.orElseSucceed((): string[] => []),
  );
const dictionaryTable = Schema.is(
  Schema.Struct({
    storage: Schema.Struct({
      engine: Schema.Struct({ name: Schema.Literal("Dictionary") }),
    }),
  }),
);
// Whether an object uses a table of the current database.
const usesTable = Effect.fnUntraced(function* (
  row: { db: string; local: string; engine: string; sql: string },
  table: string,
  // The database of a plain name in the query or condition of a dictionary. It
  // is the default one of a user, which the definition does not tell.
  assumed: string,
) {
  const parsed = yield* Effect.option(parseSql(row.sql));
  if (
    row.engine === "WindowView" &&
    (yield* windowTables(row.sql)).includes(row.local + "." + table)
  )
    return true;
  if (parsed._tag === "None")
    return separateEngine.test(row.engine) && !mentions(row.sql, table)
      ? false
      : "unclear";
  const ast = parsed.value;
  // Also a constraint, TTL, projection or default of a table.
  const used = either([
    readsHere(ast, row.db, row.local, table),
    functionTable(ast) &&
      readsHere(
        { type: "TableExpression", table_function: ast.as_table_function },
        row.db,
        row.local,
        table,
      ),
    readsUnknown(ast) && "unclear",
  ]);
  if (used || functionTable(ast)) return used;
  if (alias(ast)) {
    const args = ast.storage.engine.arguments.children.map(text);
    if (!args.length || args.includes(undefined)) return "unclear";
    // Only the internal table of a view has a dot in its name.
    if (
      args.length === 1
        ? args[0] === row.local + "." + table
        : args[0] === row.local && args[1] === table
    )
      return true;
    // However the server reads the name, no other table has one in this project.
    if (args.at(-1)!.split(".").at(-1) !== table) return false;
    // The server splits a single argument at its dot, and stores Alias(db.t) as
    // Alias('db.t'). With two, each is a whole name.
    const names = args.length === 1 ? args[0]!.split(".") : args;
    if (names.length > 2 || !names.every(Boolean)) return "unclear";
    const [name, db = row.db] = names.toReversed();
    return name === table && db === row.local;
  }
  if (row.engine === "Dictionary") {
    // A table with this engine reads a dictionary, which has its own definition.
    if (!dictionary(ast)) return dictionaryTable(ast) ? false : "unclear";
    const { name, elements } = ast.dictionary.source;
    if (name.toLowerCase() !== "clickhouse")
      return otherSource.test(name) ? false : "unclear";
    const values = new Map(
      elements.children.map((e) => [e.first.toLowerCase(), text(e.second)]),
    );
    // A named collection hides the rest.
    if (values.has("name")) return "unclear";
    const uses: Use[] = [];
    // A use in one of these is certain, whatever the others say.
    for (const key of ["where", "invalidate_query", "query"]) {
      if (!values.has(key)) continue;
      const sql = values.get(key) ?? "";
      const query = yield* Effect.option(
        parseSql(
          // A condition can qualify a column with the name of its table.
          key === "where"
            ? `SELECT 1 FROM (SELECT 1) AS \`${values.get("table")?.split(".").at(-1) ?? "t"}\` WHERE (${sql})`
            : // The server puts a condition on the keys here.
              sql.replaceAll("{condition}", "(1 = 1)"),
        ),
      );
      uses.push(
        query._tag === "None"
          ? "unclear"
          : either([
              readsHere(query.value, assumed, row.local, table),
              readsUnknown(query.value) && "unclear",
            ]),
      );
    }
    if (!values.has("query")) {
      const source = values.get("table");
      uses.push(
        source === undefined
          ? "unclear"
          : qualified(source, values.get("db") || row.db) ===
              row.local + "." + table,
      );
    }
    const use = either(uses);
    const port = elements.children.find((e) => /^port$/i.test(e.first));
    const here =
      (!values.has("host") || ownAddress(values.get("host"))) &&
      (!port || ownPort(port.second));
    return use && !here ? "unclear" : use;
  }
  // reads() covers everything that a view reads, and the one table or pattern
  // that each of the other three names.
  if (row.engine === "View" || proxy(ast)) return false;
  // Nothing but an expression, which reads() covers too.
  if (separateEngine.test(row.engine)) return false;
  if (row.engine !== "MaterializedView" || !destinationView(ast))
    return "unclear";
  const written = (ast.targets?.targets ?? []).filter((t) => t.kind === "To");
  if (written.some((to) => !to.table_name && !to.inner_engine))
    return "unclear";
  return written.some(
    (to) =>
      to.table_name === table && (to.table_database || row.db) === row.local,
  );
});
const definitions = `SELECT database AS db,currentDatabase() AS local,name,engine,${definitionText("create_table_query")} AS sql FROM system.tables WHERE NOT is_temporary AND database NOT IN ('system','INFORMATION_SCHEMA','information_schema') AND NOT (match(engine, ${sqlPattern(separate)}) AND NOT match(create_table_query, ${sqlPattern(expressions)}))`;
// The server also has tables with the engine Dictionary.
const isDictionary =
  "(engine='Dictionary' AND NOT startsWith(create_table_query,'CREATE TABLE'))";
// Everything that can call dictGet() or a function like it, read a dictionary as a
// table, or be a table of the Dictionary engine. An empty definition is hidden.
const dictionaryCalls = (own: ReadonlySet<string>) =>
  `SELECT database AS db,currentDatabase() AS local,name,engine,${definitionText("create_table_query")} AS sql FROM system.tables WHERE NOT is_temporary AND database NOT IN ('system','INFORMATION_SCHEMA','information_schema') AND (create_table_query='' OR match(create_table_query,'(?i)dict(get|has|isin|ionary)')) AND (NOT ${isDictionary} OR (database=currentDatabase() AND ${nameFilter(own)})) ORDER BY db,name`;
const dictionaryCall = Schema.is(
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^dict(ionary$|get|has|isin)/i)),
    arguments: Schema.Struct({ children: Schema.Array(Schema.Unknown) }),
  }),
);
function callsDictionary(
  value: unknown,
  home: string,
  dictionary: string,
): Use {
  if (!value || typeof value !== "object") return false;
  const uses = Object.values(value).map((item) =>
    callsDictionary(item, home, dictionary),
  );
  if (dictionaryCall(value)) {
    const name = text(value.arguments.children[0]);
    // Without a database, it is the one that the caller is connected to.
    uses.push(
      name === undefined
        ? "unclear"
        : name === dictionary || name === home + "." + dictionary,
    );
  }
  return either(uses);
}
/** What these steps leave behind. The engine of a table is not known here. */
// A migration can give a table any engine, and none of these is one.
const engineOf: { readonly [K in ObjectKind]: string } = {
  table: "",
  view: "View",
  "materialized view": "MaterializedView",
  dictionary: "Dictionary",
};
export const managedAfter = (
  steps: MigrationSteps,
  before: readonly { name: string; engine: string }[] = [],
) => {
  const engines = new Map(before.map((t) => [t.name, t.engine]));
  for (const step of singleSteps(steps)) {
    const object = createdBy(step.kind);
    if (object)
      engines.set(
        step.target,
        step.kind === "storedView" ? storedView : engineOf[object],
      );
    if (step.kind === "renameTable")
      engines.set(step.to, engines.get(step.target) ?? "");
    if (/^(drop(Table|View|Dictionary)|renameTable)$/.test(step.kind))
      engines.delete(step.target);
  }
  return Array.from(engines, ([name, engine]) => ({ name, engine }));
};
const dictionariesOf = (managed: readonly { name: string; engine: string }[]) =>
  new Set(managed.filter((t) => t.engine === "Dictionary").map((t) => t.name));
// ClickHouse itself refuses to drop a dictionary only if the default of a column
// uses it. A view that uses it makes every later insert fail.
const checkDictionaryUses = Effect.fn("Migration.checkDictionaryUses")(
  function* (
    // By the name of the dictionary.
    dropped: ReadonlyMap<string, MigrationSteps[number]>,
    own: ReadonlySet<string>,
    // Objects whose use of it was already checked in the migrations.
    checked: ReadonlySet<string> = new Set(),
  ) {
    if (!dropped.size) return;
    const db = yield* Database;
    const rows = yield* readable(
      Effect.flatMap(db.rows(dictionaryCalls(own)), viewRows),
    );
    for (const row of rows) {
      if (row.db === row.local && checked.has(row.name)) continue;
      const ast = yield* Effect.option(parseExact(row.sql));
      for (const [target, step] of dropped) {
        if (row.db === row.local && row.name === target) continue;
        const use =
          ast._tag === "None"
            ? "unclear"
            : callsDictionary(ast.value, row.local, target);
        if (use)
          return yield* fault(
            step.path,
            (use === "unclear"
              ? `Cannot tell whether ${row.db}.${row.name} (${row.engine}) uses ${target}`
              : `${row.db}.${row.name} uses ${target}`) +
              (step.kind === "dictionary"
                ? ". The new definition removes or changes an attribute or the key, so inserts or queries there could fail. Review and remove dependent objects first."
                : ". Without the dictionary, inserts or queries there would fail. Review and remove dependent objects first."),
          );
      }
    }
  },
);
/**
 * The dictionaries that no migration created. Their query can use another one in
 * ways that no definition shows, so Clickbox does not look for that. The approval
 * of a drop covers this list.
 */
const otherDictionaries = Effect.fn("Migration.otherDictionaries")(function* (
  own: ReadonlySet<string>,
) {
  const db = yield* Database;
  const list = (sql: string) =>
    Effect.flatMap(
      db.rows(sql),
      Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            db: Schema.String,
            name: Schema.String,
            uuid: Schema.String,
          }),
        ),
      ),
    );
  const tables = yield* list(
    `SELECT database AS db,name,toString(uuid) AS uuid FROM system.tables WHERE ${isDictionary} AND NOT (database=currentDatabase() AND ${nameFilter(own)}) ORDER BY db,name`,
  );
  // Such as those from a configuration file of the server.
  const others = list(
    "SELECT database AS db,name,'' AS uuid FROM system.dictionaries WHERE (database,name) NOT IN (SELECT database,name FROM system.tables) ORDER BY db,name",
  );
  // Some servers let every account read it.
  const configured = granted(
    yield* db.rows("CHECK GRANT SELECT ON system.dictionaries"),
  )
    ? yield* others
    : yield* Effect.orElseSucceed(others, () => undefined);
  let complete = configured !== undefined;
  for (const grant of ["SHOW TABLES", "SHOW DICTIONARIES"])
    complete &&= granted(yield* db.rows(`CHECK GRANT ${grant} ON *.*`));
  return { found: [...tables, ...(configured ?? [])], complete };
});
type OtherDictionaries = Effect.Success<ReturnType<typeof otherDictionaries>>;
const shownNames = 10;
export function dropWarning(
  target: string,
  { found, complete }: OtherDictionaries,
) {
  const names = found
    .slice(0, shownNames)
    .map(({ db, name }) => (db ? db + "." : "") + name);
  const more = found.length - names.length;
  if (complete && !found.length) return undefined;
  return [
    ...(found.length
      ? [
          `No migration created these dictionaries: ${names.join(", ")}${more ? ` and ${more} more` : ""}.`,
        ]
      : []),
    ...(complete
      ? []
      : [
          `This account may not see every dictionary and database on the server, so there can be ${found.length ? "more" : "dictionaries that no migration created"}.`,
        ]),
    `Clickbox did not check whether one of them uses ${target}. If one does, it may no longer reload, and then returns old values or errors.`,
  ].join(" ");
}
export const sameDictionaries = Effect.fn("Migration.sameDictionaries")(
  function* (
    path: string,
    own: ReadonlySet<string>,
    approved: OtherDictionaries | undefined,
  ) {
    const now = yield* otherDictionaries(own);
    const added = now.found.find(
      (d) =>
        !approved?.found.some(
          (a) => a.db === d.db && a.name === d.name && a.uuid === d.uuid,
        ),
    );
    if (added || (!now.complete && approved?.complete))
      return yield* fault(
        path,
        (added
          ? `Dictionary ${added.db ? added.db + "." : ""}${added.name} is new since the approval, and no migration created it.`
          : "The account can see less than at the approval.") +
          " Review the change again.",
      );
  },
);
/** Without a journal: what a preview has to check, and what it approves. */
export const reviewDictionaries = Effect.fn("Migration.reviewDictionaries")(
  function* (
    // The statements that drop one, or replace it and take something away.
    drops: MigrationSteps,
    managed: readonly { name: string; engine: string }[],
  ) {
    if (!drops.length) return undefined;
    const own = dictionariesOf(managed);
    yield* checkDictionaryUses(
      new Map(drops.map((s) => [s.target, s])),
      own,
      // An earlier statement can still remove the use.
      new Set(managed.map((t) => t.name)),
    );
    return yield* otherDictionaries(own);
  },
);
/**
 * Everything that the plan checked before a dictionary is dropped, or replaced by
 * one that takes something away. Call this right before the statement: an object
 * can use it since then.
 */
export const checkDictionaryDrop = Effect.fn("Migration.checkDictionaryDrop")(
  function* (
    step: MigrationSteps[number],
    // What exists right now from migrations.
    managed: ReturnType<typeof managedAfter>,
    approved: OtherDictionaries | undefined,
  ) {
    const own = dictionariesOf(managed);
    yield* checkDictionaryUses(
      new Map([[step.target, step]]),
      own,
      // Validation knows which attributes these use. Nothing may use a dropped
      // one.
      new Set(step.kind === "dictionary" ? managed.map((t) => t.name) : []),
    );
    yield* liveDependencies([step], managed, new Set([step.path]));
    yield* sameDictionaries(step.path, own, approved);
  },
);
// Everything that uses a table follows its name, so a swap gives it another
// table. Clickbox checks that only for the views that it manages.
const checkSwaps = Effect.fn("Migration.checkSwaps")(function* (
  pending: MigrationSteps,
  managed: readonly { name: string }[],
) {
  const swapped = new Map(
    pending.flatMap((s) =>
      s.kind === "exchangeTables"
        ? [s.target, s.to].map((name) => [name, s.path] as const)
        : [],
    ),
  );
  if (!swapped.size) return;
  const own = new Set(managed.map((t) => t.name));
  const db = yield* Database;
  const refuse = (path: string, reason: string, view: boolean) =>
    fault(
      path,
      `${reason}. Clickbox does not manage that object. Drop it before the swap and create it again afterwards` +
        (view ? ", or adopt it if Clickbox supports its definition." : "."),
    );
  const objects = yield* readable(
    Effect.flatMap(db.rows(definitions + " ORDER BY db,name"), viewRows),
  );
  // The server lists some of them itself. An alias called name would hide the
  // column that the filter needs.
  const dependents = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        table: Schema.String,
        db: Schema.String,
        dependent: Schema.String,
        local: Schema.String,
      }),
    ),
  )(
    yield* db.rows(
      `SELECT name AS table, arrayJoin(arrayDistinct(arrayConcat(arrayZip(dependencies_database,dependencies_table),arrayZip(loading_dependent_database,loading_dependent_table)))) AS dep, dep.1 AS db, dep.2 AS dependent, currentDatabase() AS local FROM system.tables WHERE database=currentDatabase() AND ${nameFilter(swapped.keys())}`,
    ),
  );
  for (const { table, db, dependent, local } of dependents)
    if (db !== local || !own.has(dependent))
      return yield* refuse(
        swapped.get(table) ?? table,
        `${db}.${dependent} uses ${table}`,
        objects.some(
          (o) =>
            o.db === db &&
            o.name === dependent &&
            o.engine === "MaterializedView",
        ),
      );
  for (const row of objects) {
    if (row.db === row.local && own.has(row.name)) continue;
    const name = row.db + "." + row.name;
    for (const [table, path] of swapped) {
      const use = yield* usesTable(row, table, row.local);
      if (use)
        return yield* refuse(
          path,
          use === "unclear"
            ? `Cannot tell whether ${name} (${row.engine}) uses ${table}`
            : `${name} uses ${table}`,
          row.engine === "MaterializedView",
        );
    }
  }
});

export const liveDependencies = Effect.fn("Migration.dependencies")(function* (
  written: MigrationSteps,
  managed: readonly { name: string; engine: string; sql?: string }[],
  // The statements that take something away from who uses a dictionary.
  taking: ReadonlySet<string> = new Set(),
  // Views that keep their own rows and that these steps drop. A query can also
  // read their internal tables, by name.
  stored: ReadonlyMap<string, StoredDrop> = new Map(),
) {
  const pending = singleSteps(written);
  const internal = new Map(
    [...stored.values()].map(({ target, view }) => [
      internalTable(view),
      "the internal table of " + target,
    ]),
  );
  const shown = (name: string) => internal.get(name) ?? name;
  yield* checkReplacingViews(pending, managed);
  yield* checkSwaps(pending, managed);
  yield* liveCycles(pending, managed);
  const db = yield* Database;
  // ClickHouse tracks MV source edges but omits explicit TO destinations.
  // Managed views were checked column-by-column by validateReplay.
  const own = new Set(managed.map((t) => t.name));
  // The ordinary views that these steps drop or replace.
  const ordinary = new Set(
    managed.filter((t) => t.engine === "View").map((t) => t.name),
  );
  // Validation checks what these read.
  const checked = new Set(
    managed
      .filter((t) =>
        ["materialized view", "dictionary"].includes(objectOf(t.engine)),
      )
      .map((t) => t.name),
  );
  const dropped = new Map(
    pending.flatMap((s) =>
      (s.kind === "dropDictionary" || taking.has(s.path)) && own.has(s.target)
        ? [[s.target, s.path] as const]
        : [],
    ),
  );
  const destinations = new Map<string, string>();
  const targets = new Map<string, string>();
  const unmanaged: { name: string; home: string; ast: unknown }[] = [];
  for (const step of pending)
    if (
      [
        "renameTable",
        "dropTable",
        "modifyColumn",
        "dropColumn",
        "renameColumn",
      ].includes(step.kind) ||
      dropped.has(step.target) ||
      ((step.kind === "dropView" || step.kind === "ordinaryView") &&
        ordinary.has(step.target)) ||
      stored.has(step.path)
    )
      targets.set(step.target, step.path);
  for (const [path, { view }] of stored) targets.set(internalTable(view), path);
  // Some queries fail once a table has another column, or read that column
  // where they meant something else with the same name.
  const added: { table: string; path: string; columns: readonly string[] }[] =
    [];
  for (const step of pending)
    if (step.kind === "addColumn")
      added.push({
        table: step.target,
        path: step.path,
        columns: declaredColumns(yield* parseSql(step.sql)),
      });
  if (!targets.size && !added.length) return;
  const views = yield* readable(
    Effect.flatMap(
      db.rows(
        `SELECT database AS db,currentDatabase() AS local,name,engine,${definitionText("create_table_query")} AS sql FROM system.tables WHERE engine='MaterializedView'`,
      ),
      viewRows,
    ),
  );
  for (const row of views) {
    if (row.db === row.local && checked.has(row.name)) continue;
    const parsed = yield* Effect.option(parseSql(row.sql));
    // An addition matters only to a view that can name the table.
    if (
      parsed._tag === "None" &&
      !targets.size &&
      !added.some(({ table }) => mentions(row.sql, table))
    )
      continue;
    if (parsed._tag === "None")
      return yield* fault(row.name, "Cannot inspect live view dependencies.");
    const ast = parsed.value;
    if (!destinationView(ast))
      return yield* fault(row.name, "Cannot verify live view dependencies.");
    unmanaged.push({ name: row.db + "." + row.name, home: row.db, ast });
    for (const dest of ast.targets?.targets ?? [])
      if (
        dest.kind === "To" &&
        dest.table_name &&
        (dest.table_database || row.db) === row.local
      )
        destinations.set(dest.table_name, row.db + "." + row.name);
  }
  const readers = yield* readable(
    Effect.flatMap(
      db.rows(
        `SELECT database AS db,currentDatabase() AS local,name,engine,${definitionText("create_table_query")} AS sql FROM system.tables WHERE engine IN ('View','Buffer','Distributed','Merge') AND database NOT IN ('system','INFORMATION_SCHEMA','information_schema')`,
      ),
      viewRows,
    ),
  );
  const wide = [...unmanaged];
  for (const row of readers) {
    if (row.db === row.local && own.has(row.name)) continue;
    const ast = yield* Effect.option(parseSql(row.sql));
    const name = row.db + "." + row.name;
    if (row.engine === "View") {
      if (ast._tag === "Some")
        wide.push({ name, home: row.db, ast: ast.value });
      else
        for (const { table, path } of added)
          if (mentions(row.sql, table))
            return yield* fault(
              path,
              "Cannot inspect " + name + ", which may read " + table + ".",
            );
    }
    for (const [target, path] of targets)
      if (
        ast._tag === "Some"
          ? reads(ast.value, row.db, row.local, target)
          : mentions(row.sql, target)
      )
        return yield* fault(
          path,
          "Live dependency from " +
            row.db +
            "." +
            row.name +
            " reads " +
            shown(target) +
            ". Review and remove dependent objects first.",
        );
  }
  const database = (views[0] ?? readers[0])?.local;
  for (const view of wide) {
    if (!database) break;
    for (const { table, path, columns } of added) {
      const reason = additionBreaks(
        view.ast,
        view.home,
        database,
        table,
        columns,
      );
      if (reason)
        return yield* fault(
          path,
          "Live dependency from " +
            view.name +
            " " +
            reason +
            ". Review and remove dependent objects first.",
        );
    }
  }
  if (!targets.size) return;
  for (const [target, path] of targets) {
    if (destinations.has(target))
      return yield* fault(
        path,
        "Live dependency from " +
          destinations.get(target) +
          " writes into " +
          shown(target) +
          ".",
      );
  }
  const deps = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        dependency: Schema.String,
        local_db: Schema.Number,
      }),
    ),
  )(
    yield* db.rows(
      `SELECT name, arrayJoin(arrayDistinct(arrayConcat(arrayZip(dependencies_database,dependencies_table),arrayZip(loading_dependent_database,loading_dependent_table)))) AS dep, dep.2 AS dependency, dep.1=currentDatabase() AS local_db FROM system.tables WHERE database=currentDatabase() AND ${nameFilter(targets.keys())}`,
    ),
  );
  for (const dep of deps)
    if (
      !dep.local_db ||
      // Validation also checks which defaults use a dictionary.
      !(dropped.has(dep.name) ? own : checked).has(dep.dependency)
    )
      return yield* fault(
        targets.get(dep.name) ?? dep.name,
        "Live dependency on " +
          shown(dep.name) +
          ". Review and remove dependent objects first.",
      );
  // The server records only the table that triggers a view. Joined tables and
  // subqueries appear in its definition alone.
  for (const [target, path] of targets)
    for (const view of unmanaged)
      if (database && reads(view.ast, view.home, database, target))
        return yield* fault(
          path,
          "Live dependency from " +
            view.name +
            " reads " +
            shown(target) +
            ". Review and remove dependent objects first.",
        );
  // Neither the server nor the checks above find an Alias, a table made from a
  // table function, or a subquery in a constraint, projection or dictionary. They
  // keep working when a column changes, unless they use it, but break without
  // the table. Unlike a swap, stop only for a certain use.
  const removed = [...targets].filter(
    ([target, path]) =>
      stored.has(path) ||
      pending.some(
        (s) =>
          s.target === target &&
          (s.kind === "renameTable" ||
            s.kind === "dropTable" ||
            dropped.has(target) ||
            // The steps that drop or replace an ordinary view.
            ordinary.has(target)),
      ),
  );
  if (!removed.length) return;
  const others = yield* Effect.flatMap(
    db.rows(
      definitions +
        " AND engine NOT IN ('MaterializedView','View','Buffer','Distributed','Merge') AND notEmpty(create_table_query) ORDER BY db,name",
    ),
    viewRows,
  );
  for (const row of others) {
    if (row.db === row.local && own.has(row.name)) continue;
    // The approval covers other dictionaries: see otherDictionaries.
    const listed =
      row.engine === "Dictionary" && !row.sql.startsWith("CREATE TABLE");
    for (const [target, path] of removed)
      if (
        !(listed && dropped.has(target)) &&
        (yield* usesTable(row, target, "")) === true
      )
        return yield* fault(
          path,
          `Live dependency from ${row.db}.${row.name} uses ${shown(target)}. Review and remove dependent objects first.`,
        );
  }
});

export const deploymentIdentity = Effect.fn("Migration.deploymentIdentity")(
  function* (
    project: string | undefined,
    expected: readonly { name: string }[],
    // The tables that views on the target replace. Each has another UUID after
    // every refresh, so no approval can depend on it.
    replaced: ReadonlySet<string>,
  ) {
    const db = yield* Database;
    const identity = yield* targetIdentity(project);
    const objects = yield* db.rows(
      `SELECT name,toString(uuid) AS uuid FROM system.tables WHERE database=currentDatabase() AND ${nameFilter(expected.map((t) => t.name).filter((name) => !replaced.has(name)))} ORDER BY name`,
    );
    return { identity, objects };
  },
);

// Every name in use. Another session can be creating or dropping an object, and
// its definition is then empty, so do not read definitions here.
const liveNames = Effect.gen(function* () {
  const db = yield* Database;
  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ name: Schema.String })),
  )(
    yield* db.rows(
      "SELECT name FROM system.tables WHERE database = currentDatabase() AND is_temporary = 0 AND name != '_clickbox_migrations' AND NOT (database = 'clickbox' AND name IN ('migrations','backfills'))",
    ),
  );
  return rows.map((row) => row.name);
});

const occupied = (path: string, name: string) =>
  fault(
    path,
    "Existing unmanaged object " + name + ". Review ownership before applying.",
  );
// IF NOT EXISTS keeps a view that someone else created, with its own query. A
// project without an ID has no other ownership checks.
const unmanagedViews = Effect.fn("Migration.unmanagedViews")(function* (
  applied: MigrationSteps,
  pending: MigrationSteps,
) {
  if (!pending.some((s) => creates(s, "materialized view"))) return;
  const managed = new Set<string>();
  for (const step of applied) {
    if (creates(step)) managed.add(step.target);
    if (/^drop(View|Table|Dictionary)$/.test(step.kind))
      managed.delete(step.target);
    if (step.kind === "renameTable") {
      managed.delete(step.target);
      managed.add(step.to);
    }
  }
  const live = new Set(yield* liveNames);
  for (const step of pending) {
    if (creates(step, "materialized view") && live.has(step.target))
      if (!managed.has(step.target))
        return yield* occupied(step.path, step.target);
    // A pending statement can remove the old object first.
    if (/^(drop(View|Table|Dictionary)|renameTable)$/.test(step.kind))
      live.delete(step.target);
  }
});

// The UUID shows whether a replacement ran, and what it would replace.
export const checkReplacing = Effect.fn("Migration.checkReplacing")(function* (
  replacing: MigrationSteps[number] | undefined,
) {
  if (!replacing) return;
  const [database] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ engine: Schema.String })]),
  )(
    yield* (yield* Database).rows(
      "SELECT engine FROM system.databases WHERE name=currentDatabase()",
    ),
  );
  if (!/^(Atomic|Shared|Replicated)$/.test(database.engine))
    return yield* fault(
      replacing.path,
      replacing.kind === "dictionary"
        ? `CREATE OR REPLACE DICTIONARY needs a database that gives dictionaries a UUID, and this one uses the ${database.engine} engine. Use DROP DICTIONARY and CREATE DICTIONARY.`
        : `CREATE OR REPLACE VIEW needs a database that gives views a UUID, and this one uses the ${database.engine} engine. Use DROP VIEW and CREATE VIEW.`,
    );
});
// The name of the hidden table has the UUID of its view, and nothing else proves
// that a view is still the one that Clickbox recorded.
export const needsUuids = Effect.fn("Migration.needsUuids")(function* (
  pending: MigrationSteps,
) {
  const step = pending.find((s) => s.kind === "storedView");
  if (!step) return;
  const [database] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ engine: Schema.String })]),
  )(
    yield* (yield* Database).rows(
      "SELECT engine FROM system.databases WHERE name=currentDatabase()",
    ),
  );
  if (!/^(Atomic|Shared|Replicated)$/.test(database.engine))
    return yield* fault(
      step.path,
      `${step.target} is a materialized view that keeps its own rows. Clickbox supports that only in a database that gives views a UUID, and this one uses the ${database.engine} engine.`,
    );
});
// Elsewhere another replica can still finish a refresh after DROP VIEW.
export const atomicOnly = Effect.fn("Migration.atomicOnly")(function* (
  pending: MigrationSteps,
) {
  const step = pending.find(
    (s) => (s.kind === "view" && s.replaces) || s.kind === "exchangeTables",
  );
  if (!step) return;
  const db = yield* Database;
  const rows = yield* db.rows(
    "SELECT engine FROM system.databases WHERE name=currentDatabase()",
  );
  if (
    !Schema.is(
      Schema.Tuple([Schema.Struct({ engine: Schema.Literal("Atomic") })]),
    )(rows)
  )
    return yield* fault(
      step.path,
      step.kind === "exchangeTables"
        ? "EXCHANGE TABLES is only supported in Atomic databases, so not on ClickHouse Cloud."
        : "Views that replace their table are only supported in Atomic databases, so not on ClickHouse Cloud. Use APPEND, or a database with the Atomic engine.",
    );
});

// Adds the view that keeps replacing a table. The drift is certain without it,
// so report that even if the views cannot be read.
const explained = Effect.fn("Migration.explained")(function* <
  C extends { readonly name: string; readonly change: string },
>(changes: readonly C[]) {
  const views = yield* replacingViews(
    changes.filter((c) => c.change === "replaced").map((c) => c.name),
  ).pipe(Effect.orElseSucceed(() => new Map<string, string>()));
  return changes.map((c): C & { view?: string } => {
    const view = c.change === "replaced" ? views.get(c.name) : undefined;
    return view ? { ...c, view } : c;
  });
});

const recordedView = Effect.fnUntraced(function* (
  step: MigrationSteps[number],
  recorded: ReadonlyMap<string, string>,
) {
  return (
    recorded.get(step.target) ??
    (yield* fault(
      step.path,
      `Your migrations did not record which view ${step.target} is, so Clickbox does not drop it.`,
    ))
  );
});

export const preflight = Effect.fn("Migration.preflight")(function* (
  root: string,
  steps: MigrationSteps,
  pending: MigrationSteps,
  reviewed: Reviewed,
  project?: string,
  events: readonly Event[] = [],
  // Issue a token even if the plan does not need one, so that it can be pinned.
  pin = false,
  // Started backfills that this checkout has no files for.
  missingJobs: readonly string[] = [],
  // The statements that can run now. The others wait for the copy of a rebuild
  // and get an approval of their own, but whatever refuses them does so here.
  now: MigrationSteps = pending,
) {
  for (const step of pending) {
    if (!creates(step, "materialized view")) continue;
    const user = viewDefiner(yield* parseSql(step.sql));
    if (!user) continue;
    const db = yield* Database;
    const missing = fault(
      step.path,
      "Cannot verify materialized view DEFINER " +
        user +
        ". Check the target account and system.users visibility before deploying.",
    );
    if (
      !(yield* db
        .rows("SELECT 1 FROM system.users WHERE name = {user:String}", { user })
        .pipe(Effect.mapError(() => missing))).length
    )
      return yield* missing;
  }
  yield* checkDefiners(pending);
  const applied = steps.slice(0, steps.length - pending.length);
  yield* atomicOnly(pending);
  const unsupported = pending.find((s) => s.kind === "storedView");
  if (unsupported)
    return yield* fault(
      unsupported.path,
      `${unsupported.target} is a materialized view that keeps its own rows. Clickbox can only adopt one, not create it in another database yet.`,
    );
  const sensitive = now.some((s) => classify(s, reviewed).approval);
  // Each statement checks its table against the identities approved here.
  const approve = Effect.fnUntraced(function* (
    managed: readonly { name: string }[],
    others?: OtherDictionaries,
    stored?: ReadonlyMap<string, StoredDrop>,
  ) {
    const identities = new Map<string, string>();
    if (!sensitive && !(pin && now.length))
      return { token: undefined, identities, sensitive };
    const target = yield* deploymentIdentity(
      project,
      managed,
      new Set(replacedBy(applied).values()),
    );
    for (const row of target.objects)
      if (
        Schema.is(Schema.Struct({ name: Schema.String, uuid: Schema.String }))(
          row,
        )
      )
        identities.set(row.name, row.uuid);
    // A token shown without the warning must never approve a sensitive plan.
    const reviewedAs = [
      ...(sensitive ? [] : ["not sensitive"]),
      ...(missingJobs.length ? [{ missingJobs }] : []),
      ...(others ? [{ others }] : []),
      // Not the number of rows, because every insert changes that.
      ...(stored?.size
        ? [
            {
              stored: [...stored.values()].map((drop) => [
                drop.target,
                drop.view,
                drop.table ?? "gone",
              ]),
            },
          ]
        : []),
    ];
    return {
      token: approval(
        project ?? "legacy",
        now,
        hash([target, managed, ...reviewedAs]),
      ),
      identities,
      sensitive,
    };
  });
  if (
    !project &&
    !sensitive &&
    !pending.some((s) => s.kind === "view" && s.replaces) &&
    // A new column can break a view, and only a replay finds that. A CREATE
    // DICTIONARY needs proof that nothing had its name.
    !steps.some((s) => creates(s, "view", "dictionary")) &&
    // Everything else needs a replay to find what ClickHouse refuses, and a
    // live table can have another engine, where a setting deletes rows.
    pending.every((s) =>
      ["create", "view", "insert", "addColumn"].includes(s.kind),
    )
  ) {
    yield* unmanagedViews(applied, pending);
    yield* checkReplacingViews(pending, []);
    // An insert can fail in any view.
    if (
      pending.some(
        (s) => creates(s, "materialized view") || s.kind === "insert",
      ) &&
      steps.some((s) => creates(s, "materialized view"))
    )
      yield* (yield* openReplay(root)).checked(steps, pending);
    if (!pin || !pending.length)
      return {
        ...(yield* approve([])),
        proposed: undefined,
        views: undefined,
        others: undefined,
        stored: undefined,
      };
    // This path has no drift check, and pending statements can use a table that
    // no migration created. The token therefore includes live definitions.
    const { external } = yield* openReplay(root);
    const names = new Set(
      [...external, ...steps].flatMap((s) =>
        s.kind === "renameTable" ? [s.target, s.to] : [s.target],
      ),
    );
    const live = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ name: Schema.String, sql: DefinitionText })),
    )(
      yield* (yield* Database).rows(
        `SELECT name, ${definitionText("create_table_query")} AS sql FROM system.tables WHERE database = currentDatabase() AND ${nameFilter(names)} ORDER BY name`,
      ),
    );
    return {
      ...(yield* approve(live)),
      proposed: undefined,
      views: undefined,
      others: undefined,
      stored: undefined,
    };
  }
  // One engine replays the applied history, then continues with the pending
  // statements. It closes before any of them reaches the target.
  const replay = yield* openReplay(root);
  const current = yield* expectedFrom(replay, applied);
  const {
    changes: found,
    expected,
    actual,
  } = yield* drift(applied, root, [], events, current);
  const repairs = found.length
    ? yield* awaitsRepair(
        applied,
        pending,
        expected,
        reviewed.rewrites,
        new Set(found.map((c) => c.name)),
      )
    : new Set<string>();
  // What a pending statement would drop can be gone already.
  const drops = pending.filter((s) => reviewed.storedDrops.has(s.path));
  const recorded = drops.length
    ? yield* recordedIdentities(applied, events)
    : new Map<string, string>();
  const stored = new Map<string, StoredDrop>();
  const missing = new Set<string>();
  for (const step of drops) {
    if (actual.some((t) => t.name === step.target)) continue;
    stored.set(
      step.path,
      yield* storedGone(
        step.path,
        step.target,
        yield* recordedView(step, recorded),
      ),
    );
    missing.add(step.target);
  }
  const changes = found.filter(
    (c) => !repairs.has(c.name) && !missing.has(c.name),
  );
  if (changes.length) {
    const cause = (yield* explained(changes)).find((c) => c.view);
    const security = changes.flatMap((c) =>
      "runs" in c && c.runs ? [" " + driftNote(c.name, c.runs)] : [],
    );
    return yield* fault(
      [...new Set(changes.map((c) => c.name))].join(", "),
      "Managed schema drift. Run clickbox schema diff before deploying." +
        (cause
          ? ` View ${cause.view} replaces ${cause.name} on every refresh. Drop that view, then review schema accept.`
          : "") +
        security.join(""),
    );
  }
  for (const step of drops)
    if (!stored.has(step.path))
      stored.set(
        step.path,
        yield* storedDrop(
          step.path,
          step.target,
          yield* recordedView(step, recorded),
        ),
      );
  const names = new Set(expected.map((o) => o.name));
  // It may replace a view that is created in the same run.
  yield* checkReplacing(pending.find(mayReplace));
  // Renames and changes in place prove identity by UUID. Refuse before the
  // first statement, not after part of the migration has run.
  for (const target of new Set(
    pending
      // Replacing a view changes its UUID, and that proves the outcome.
      .filter((s) => altersInPlace(s.kind) || mayReplace(s))
      .flatMap((s) =>
        s.kind === "exchangeTables" ? [s.target, s.to] : [s.target],
      ),
  ))
    if (names.has(target)) yield* tableIdentity(target);
  // The token leaves out tables that an applied view replaces, because each
  // refresh gives them another UUID. A swap must not run without that check.
  const moving = new Set(replacedBy(applied).values());
  for (const step of pending) {
    if (step.kind === "renameTable" && moving.delete(step.target))
      moving.add(step.to);
    if (step.kind === "dropTable") moving.delete(step.target);
    if (step.kind !== "exchangeTables") continue;
    const table = [step.target, step.to].find((name) => moving.has(name));
    if (table)
      return yield* fault(
        step.path,
        `A view on the target replaces ${table} on every refresh, so an approval cannot cover that table yet. Apply the migration that drops the view first, without this swap. Then plan the swap.`,
      );
  }
  // Compare ownership against the initial live snapshot. A pending DROP VIEW
  // removes the name from the simulated state before its replacement CREATE.
  const unmanaged = new Set(
    (yield* liveNames).filter((name) => !names.has(name)),
  );
  for (const step of pending) {
    if (reviewed.absent.has(step.path)) yield* canSeeDrop(step);
    if (creates(step)) {
      if (unmanaged.has(step.target))
        return yield* occupied(step.path, step.target);
      names.add(step.target);
    } else if (
      reviewed.absent.has(step.path) &&
      /^drop(Table|View|Dictionary)$/.test(step.kind)
    ) {
      if (unmanaged.has(step.target))
        return yield* occupied(step.path, step.target);
    } else if (!names.has(step.target))
      return yield* fault(
        step.path,
        "Refusing to modify unmanaged object " + step.target,
      );
    if (/^(drop(View|Table|Dictionary)|renameTable)$/.test(step.kind))
      names.delete(step.target);
    if (step.kind === "renameTable") {
      if (names.has(step.to) || unmanaged.has(step.to))
        return yield* fault(
          step.path,
          "Occupied rename destination " + step.to,
        );
      names.add(step.to);
    }
  }
  const proposed = pending.length
    ? yield* expectedFrom(replay, steps, pending)
    : current;
  const taking = pending.filter(
    (s) =>
      (s.kind === "dropDictionary" && !reviewed.absent.has(s.path)) ||
      reviewed.replacedDictionaries.get(s.path)?.takes,
  );
  const present = managedAfter(applied);
  const dictionaries = dictionariesOf(present);
  yield* checkDictionaryUses(
    // Also of one that this run creates, so that it does not stop halfway.
    new Map(taking.map((s) => [s.target, s])),
    dictionaries,
    // An earlier statement can still remove the use.
    new Set(present.map((t) => t.name)),
  );
  const others = taking.length
    ? yield* otherDictionaries(dictionaries)
    : undefined;
  yield* liveDependencies(
    pending.filter(
      (s) =>
        !reviewed.absent.has(s.path) &&
        // Nothing is sent for one that is gone.
        (!stored.has(s.path) || stored.get(s.path)!.table),
    ),
    expected,
    new Set(taking.map((s) => s.path)),
    new Map([...stored].filter(([, drop]) => drop.table)),
  );
  yield* checkReplacedTables(pending, expected);
  const views = yield* checkKeptViews(
    steps,
    pending,
    expected,
    proposed.expected,
    replay,
    reviewed.rewrites,
    now.length,
  );
  return {
    ...(yield* approve(expected, others, stored)),
    proposed,
    views,
    others,
    stored,
  };
}, Effect.scoped);

export const compareLive = Effect.fn("Schema.compareLive")(function* (
  root: string,
) {
  const steps = yield* load(root);
  const id = yield* projectId(root);
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const external = yield* externalSteps(root);
  const events = yield* readHistory({ steps, external }, journal.read);
  const pending = yield* Effect.fromResult(plan(steps, events));
  const found = yield* drift(
    steps.slice(0, steps.length - pending.length),
    root,
    [],
    events,
  );
  return { ...found, changes: yield* explained(found.changes) };
});

// What the DDL log says about an attempt whose answer was lost. It looks once.
const sharedOutcome = Effect.fn("Migration.sharedOutcome")(function* (
  cluster: Cluster,
  step: MigrationSteps[number],
  attempt: string,
) {
  const found = yield* cluster.follow(step, attempt, false, 0).pipe(
    Effect.flatMap((entry) =>
      // Without an entry, the query log of this server can prove it, if it
      // shows that this exact statement finished and waited for all replicas.
      entry.is !== "missing" && entry.is !== "unclear"
        ? Effect.succeed(entry)
        : Effect.flatMap(terminal(attempt, step.sql, waitedForAll), (ended) =>
            ended === "finished"
              ? cluster.arrived(step, Date.now(), attempt)
              : Effect.succeed(entry),
          ),
    ),
    Effect.mapError((error) =>
      error instanceof InvalidMigration
        ? error
        : fault(
            step.path,
            "Cannot read the DDL log in Keeper, which shows what became of this statement. Run GRANT SELECT ON system.zookeeper TO this account. No history was recorded.",
          ),
    ),
  );
  // Somebody else can have made the same change while this request is on its way.
  if (found.is === "missing" && changesParts(step.kind))
    return yield* fault(
      step.path,
      `Keeper has no mutation of this statement. The request may still arrive, or somebody stopped it. See ${byHand} for what to check and how to finish it. No history was recorded.`,
    );
  if (found.is === "missing" || found.is === "unclear")
    return yield* fault(
      step.path,
      `The DDL log of the database does not show what became of this attempt. The request may still arrive, or ClickHouse has removed its entry, because it keeps only the latest ones. Do not undo the change if you see it. The query log of the server that got the request can still prove it, so connect to each server and resolve there. If that does not help, see https://clickbox.dev/docs/recovery#replicated-tables. No history was recorded.`,
    );
  if (found.is === "open")
    return yield* fault(
      step.path,
      found.reason + (found.next ?? lookAgain) + " No history was recorded.",
    );
  return found.is;
});

// Without this proof the attempt stays blocked.
const dropEnded = Effect.fn("Migration.dropEnded")(function* (
  attempt: string,
  path: string,
) {
  const db = yield* Database;
  const count = (sql: string) =>
    db.rows(sql, { attempt }).pipe(
      Effect.map((rows) =>
        Schema.is(Schema.Tuple([Schema.Struct({ n: Schema.Number })]))(rows)
          ? rows[0].n
          : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
  const running = yield* count(
    "SELECT toUInt32(count()) AS n FROM system.processes WHERE query_id={attempt:String}",
  );
  if (running)
    return yield* fault(
      path,
      "DROP VIEW is still waiting for a refresh to stop. Try again later. No history was recorded.",
    );
  // Whoever can read this table sees the queries of every user.
  if (running === 0) return;
  const finished = yield* count(
    "SELECT toUInt32(count()) AS n FROM system.query_log WHERE query_id={attempt:String} AND is_initial_query AND type != 'QueryStart'",
  );
  if (!finished)
    return yield* fault(
      path,
      "Cannot prove that DROP VIEW has ended. Grant SELECT on system.processes, or on system.query_log and wait until the log flushes. No history was recorded.",
    );
});

// The UUIDs prove nothing while the swap can still finish.
const exchangeEnded = Effect.fn("Migration.exchangeEnded")(function* (
  attempt: string,
  path: string,
) {
  const db = yield* Database;
  const rows = yield* db
    .rows(
      "SELECT toUInt32(count()) AS n FROM system.processes WHERE query_id={attempt:String}",
      { attempt },
    )
    .pipe(
      Effect.mapError(() =>
        fault(
          path,
          "Cannot check whether EXCHANGE TABLES is still running. Grant SELECT on system.processes. No history was recorded.",
        ),
      ),
    );
  if (!Schema.is(Schema.Tuple([Schema.Struct({ n: Schema.Literal(0) })]))(rows))
    return yield* fault(
      path,
      "EXCHANGE TABLES is still running. Try again later, and do not run it yourself. No history was recorded.",
    );
});

export const resolveAttempt = Effect.fn("Migration.resolve")(function* (
  root: string,
  attempt: string,
  // A person says that every replica has the change.
  repaired = false,
) {
  const steps = yield* load(root);
  const id = yield* projectId(root);
  const external = yield* externalSteps(root);
  return yield* onCluster(
    { steps, external },
    id,
    settleAttempt(root, steps, id, attempt, repaired),
  );
});
const settleAttempt = Effect.fn("Migration.settle")(function* (
  root: string,
  steps: MigrationSteps,
  id: string | undefined,
  attempt: string,
  repaired: boolean,
) {
  const journal = yield* MigrationJournal.pipe(
    Effect.provide(MigrationJournal.clickhouse(id)),
  );
  const events = yield* journal.read;
  const result = plan(steps, events);
  if (Result.isFailure(result) && result.failure instanceof UnresolvedAttempt) {
    const { path } = result.failure;
    const attempts = new Set(
      withoutRejections(events)
        .filter((e) => e.path === path && e.phase !== "identity")
        .map((e) => e.attempt),
    );
    // Each could have swapped the tables, so their names prove nothing.
    if (
      attempts.size > 1 &&
      steps.find((s) => s.path === path)?.kind === "exchangeTables"
    )
      return yield* fault(
        path,
        `This swap has more than one attempt that Clickbox cannot rule out: ${[...attempts].sort().join(" and ")}. If both ran, the second one undid the first, so the tables do not show what happened. Keep writes paused and do not run EXCHANGE TABLES yourself. See the recovery guide. No history was recorded.`,
      );
  }
  if (
    !Result.isFailure(result) ||
    !(result.failure instanceof UnresolvedAttempt) ||
    result.failure.attempt !== attempt
  )
    return yield* fault(attempt, "Expected the exact unresolved attempt ID.");
  const path = result.failure.path;
  const index = steps.findIndex((s) => s.path === path);
  const step = steps[index]!;
  const views = yield* validateDeployment(steps);
  const { rewrites, absent, idle, storedDrops } = views;
  const cluster = yield* ActiveCluster;
  if (cluster) {
    yield* cluster.extend(steps, views);
    yield* cluster.check(path);
  }
  if (repaired) {
    if (!cluster)
      return yield* fault(
        path,
        "--repaired is only for projects with replicated tables. No history was recorded.",
      );
    yield* recordsTables(path);
    // Before the rest, which looks at whatever has this name now.
    if (
      cluster.changes(step) &&
      !attempt.endsWith(":" + (yield* tableIdentity(step.target)))
    )
      return yield* fault(
        path,
        `--repaired does not fit this attempt, because ${step.target} is not the table that the statement changed. No history was recorded.`,
      );
    yield* cluster.repaired(step, attempt);
  }
  // `migrate apply` never sends the copy of a rebuild either.
  const copied = step.kind === "insert" && !!step.copy;
  if (absent.has(path) || copied) {
    // It was never sent, so there is nothing to compare.
    const verified = {
      attempt,
      path,
      digest: step.digest,
      phase: "verified",
    } as const;
    if (!copied) yield* provenAbsent(step);
    yield* Effect.fromResult(plan(steps, [...events, verified]));
    yield* journal.append(verified);
    return { path, attempt };
  }
  const event = { attempt, path, digest: step.digest };
  const resolved = { ...event, phase: "verified" } as const;
  if (
    cluster &&
    !repaired &&
    step.kind !== "insert" &&
    (yield* sharedOutcome(cluster, step, attempt)) === "refused"
  ) {
    const failed = { ...event, phase: "failed" } as const;
    yield* Effect.fromResult(plan(steps, [...events, failed]));
    yield* journal.append(failed);
    return {
      path,
      attempt,
      rejected: true,
      pinned: pinned(events, step.digest),
    };
  }
  if (step.kind === "exchangeTables") {
    const [a, b] = attempt.split(":").slice(1);
    // Look for the statement first. If it ends in between, the UUIDs show it.
    yield* exchangeEnded(attempt, path);
    const now = [
      yield* tableIdentity(step.target),
      yield* tableIdentity(step.to),
    ];
    if (a && b && now[0] === a && now[1] === b) {
      if (!(yield* exchangeRejected(attempt, step, [a, b])))
        return yield* fault(
          path,
          `The tables are not swapped and the statement is not running, but ClickHouse has no record that it refused it, so the request may still arrive. Do not run EXCHANGE TABLES yourself while that is possible, because a second swap undoes the first. The recovery guide says how to rule it out. Before the swap, ${step.target} had UUID ${a} and ${step.to} had ${b}. No history was recorded.`,
        );
      const rejected = { ...event, phase: "failed" } as const;
      yield* Effect.fromResult(plan(steps, [...events, rejected]));
      yield* journal.append(rejected);
      return {
        path,
        attempt,
        rejected: true,
        swap: true,
        pinned: pinned(events, step.digest),
      };
    }
    if (!a || !b || now[0] !== b || now[1] !== a)
      return yield* fault(
        path,
        "Cannot prove the swap, because " +
          step.target +
          " or " +
          step.to +
          " is now another table. No history was recorded.",
      );
  }
  if (
    step.kind === "renameTable" &&
    !attempt.endsWith(":" + (yield* tableIdentity(step.to)))
  )
    return yield* fault(path, "Cannot prove rename identity.");
  if (
    step.kind !== "renameTable" &&
    step.kind !== "exchangeTables" &&
    (altersInPlace(step.kind) || cluster?.changes(step)) &&
    !attempt.endsWith(":" + (yield* tableIdentity(step.target)))
  )
    return yield* fault(
      path,
      step.kind === "modifyColumn"
        ? "Cannot prove column change on the original table."
        : "Cannot prove the change on the original table.",
    );
  if (
    rewrites.has(path) &&
    (step.kind !== "modifyColumn" ||
      !step.dataType ||
      (yield* rewriteState(
        step.target,
        step.column,
        step.dataType,
        attempt,
      )) !== "done")
  )
    return yield* fault(
      path,
      "Cannot prove rewrite completion. Wait for mutations on " +
        step.target +
        " to finish, then inspect system.mutations before resolving.",
    );
  yield* Effect.fromResult(plan(steps, [...events, resolved]));
  // Keeper has shown that it is done on every replica.
  if (changesParts(step.kind) && cluster) {
    yield* journal.append(resolved);
    return { path, attempt };
  }
  if (changesParts(step.kind)) {
    const state = yield* partsState(step, attempt).pipe(
      Effect.mapError((error) =>
        fault(
          path,
          `Cannot read the mutations of ${step.target}. Grant SELECT on system.mutations. ${error.message} No history was recorded.`,
        ),
      ),
    );
    if (state.is === "running")
      return yield* fault(
        path,
        `ClickHouse is still working on this statement${state.left ? `, with ${state.left} parts left` : ""}. Resolve it again when system.mutations shows it as done. No history was recorded.`,
      );
    if (state.is === "failed")
      return yield* fault(
        path,
        keepsFailing(step, state) + " No history was recorded.",
      );
    if (state.is === "unknown")
      return yield* fault(
        path,
        "The server has no record of this statement. If it can no longer arrive, run it yourself once, with SETTINGS alter_sync = 1, mutations_sync = 1, and resolve again. It is safe to run twice. No history was recorded.",
      );
    if (state.is === "done") {
      yield* journal.append(resolved);
      return { path, attempt };
    }
    const stopped = { ...event, phase: "failed" } as const;
    yield* Effect.fromResult(plan(steps, [...events, stopped]));
    yield* journal.append(stopped);
    return { path, attempt, rejected: true, stopped: true };
  }
  if (step.kind === "insert") {
    yield* insertOutcome(attempt, step.target);
    if (cluster) {
      const found = yield* cluster
        .landed(step, attempt, Date.now() + 2000, true)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "InvalidMigration"
              ? error
              : fault(
                  path,
                  `Cannot check that every replica has these rows. Run GRANT SELECT ON system.zookeeper and system.parts TO this account. ${error.message} No history was recorded.`,
                ),
          ),
        );
      if (found.is === "open")
        return yield* fault(
          path,
          found.reason + lookAgain + " No history was recorded.",
        );
    }
    yield* journal.append(resolved);
    return { path, attempt };
  }
  const created = creates(step);
  // The UUID of what CREATE OR REPLACE was sent to replace.
  const old = mayReplace(step) ? attempt.split(":")[1] : undefined;
  if (
    created &&
    (yield* createRejected(attempt, step.target, step.sql, old)) &&
    (yield* nothingCreated(step, old))
  ) {
    const rejected = { ...event, phase: "failed" } as const;
    yield* Effect.fromResult(plan(steps, [...events, rejected]));
    yield* journal.append(rejected);
    return {
      path,
      attempt,
      rejected: true,
      pinned: pinned(events, step.digest),
    };
  }
  const fresh = rebuildsIn(steps).some((r) => r.create === step);
  // Someone else can have created the same view, or the new table of a rebuild,
  // which restart may drop later. Where absence cannot be proved, nothing else
  // could clear the attempt, so an equal one counts there.
  if (
    ((creates(step, "view", "dictionary") && !old) || fresh) &&
    (yield* provesAbsence) &&
    (yield* createLogged(attempt, step.sql))
  )
    return yield* fault(
      path,
      `ClickHouse refused this statement, so it did not create ${step.target}. The attempt can be cleared once ${step.target} is absent. Find out who created it before you rename or drop it, then resolve again. No history was recorded.`,
    );
  const present = old ? yield* tableUuid(step.target) : undefined;
  if (old && present === old)
    return yield* fault(
      path,
      `${step.target} is still the ${step.kind === "dictionary" ? "dictionary" : "view"} from before this statement, and Clickbox cannot prove that ClickHouse refused it, so the request may still arrive and would then ${lateEffect(step)}. Do not run the statement yourself until you have ruled that out. The recovery guide says how. No history was recorded.`,
    );
  const compared = new Map<string, string>();
  const replay = yield* openReplay(root);
  const before = yield* replay.at(steps.slice(0, index));
  const after = yield* replay.at(steps.slice(0, index + 1));
  const names = new Set([...before, ...after].map((t) => t.name));
  const live = yield* inspectAgainst(
    after,
    steps.slice(0, index + 1),
    names,
    compared,
  );
  const shown = yield* asShown(after, live);
  if (
    // Two tables with the same definition can swap, and a view can be replaced
    // by an equal one. The UUIDs prove it. A key that the server hides proves
    // nothing, so if only that changes, the definitions are the same too.
    (step.kind !== "exchangeTables" &&
      !old &&
      !differences(yield* asShown(before, live), shown).length) ||
    differences(shown, live).length ||
    // The definition must belong to a view with another UUID.
    (old &&
      (!present ||
        /^0[-0]+$/.test(present) ||
        (yield* tableUuid(step.target)) !== present))
  )
    return yield* fault(
      path,
      "Cannot prove the intended change is present." +
        (mayReplace(step)
          ? ` The request may still arrive and would then ${lateEffect(step)}. See the recovery guide before you run it yourself.`
          : "") +
        (created && !old
          ? " A rejected CREATE can be cleared once " +
            step.target +
            " is absent and system.query_log on the executing server holds its exception. This needs SHOW TABLES and access to system.query_log and system.processes, and is not possible on ClickHouse Cloud or a Replicated database."
          : "") +
        " No history was recorded.",
    );
  // The definition changes first, and the files go later.
  const uncleaned = yield* notCleaned(step, idle);
  if (uncleaned)
    return yield* fault(path, uncleaned + " No history was recorded.");
  if (
    /^drop(View|Table|Dictionary)$/.test(step.kind) &&
    before.some((t) => t.name === step.target) &&
    (yield* tableExists(step.target))
  )
    return yield* fault(
      path,
      `${step.target} still exists, although system.tables does not list it for this account. No history was recorded.`,
    );
  // The view disappears before the server has stopped its refresh, which can
  // still swap in another table. The statement ends after that.
  const replaced =
    step.kind === "dropView" &&
    replacedBy(steps.slice(0, index)).get(step.target);
  if (replaced) yield* dropEnded(attempt, path);
  const kept = replaced || step.target;
  const empty = fresh ? yield* emptyIdentity(kept) : undefined;
  const uuid = fresh
    ? empty === compared.get(kept)
      ? empty
      : undefined
    : id && (step.kind === "create" || replaced)
      ? yield* createdIdentity(kept)
      : undefined;
  const identified = !!id && fresh;
  if (identified) {
    yield* recordsTables(path);
    if (!uuid)
      return yield* fault(
        path,
        `${kept} is not empty or not as the migration defines it, so Clickbox cannot tell whether this migration created it. clickbox rebuild restart could drop it later with its rows. If it is somebody else's table, rename it. If its rows are not needed, empty it. Then resolve again. No history was recorded.`,
      );
  }
  // No later statement runs before this one is resolved. So if it still is not,
  // the UUID above is of the table that it left, and not of a newer one.
  const now = plan(steps, yield* journal.read);
  if (
    !Result.isFailure(now) ||
    !(now.failure instanceof UnresolvedAttempt) ||
    now.failure.attempt !== attempt
  )
    return yield* fault(
      path,
      "Another command ended this attempt first. Nothing more was recorded. Check migrate status.",
    );
  // The rows are in its internal table, which can outlive the view.
  // This is the last look before the drop is recorded.
  if (storedDrops.has(path))
    yield* storedGone(
      path,
      step.target,
      yield* recordedView(
        step,
        yield* recordedIdentities(steps.slice(0, index), events),
      ),
    );
  yield* journal.append(
    {
      ...resolved,
      ...(uuid ? { table_ids: tableIds([{ name: kept, uuid }]) } : {}),
      // See statedBy. The same UUID as before, so older versions read it too. It
      // comes from the attempt, because somebody can replace the table by now.
      ...(repaired
        ? {
            table_ids: tableIds([
              { name: step.target, uuid: attempt.split(":").at(-1)! },
            ]),
          }
        : {}),
      ...(id && step.kind === "exchangeTables"
        ? {
            table_ids: tableIds([
              { name: step.target, uuid: attempt.split(":")[2]! },
              { name: step.to, uuid: attempt.split(":")[1]! },
            ]),
          }
        : {}),
    },
    identified || repaired,
  );
  return { path, attempt, repaired: repaired || undefined };
}, Effect.scoped);
