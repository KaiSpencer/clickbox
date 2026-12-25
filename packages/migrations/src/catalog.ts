import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DatabaseShape } from "@clickbox/core";
import { parseSql } from "@clickbox/core/parser";
import { fault, InvalidMigration } from "./changes.ts";
import { exchange, singleSteps } from "./model.ts";
import {
  alteredSettings,
  declaredColumns,
  names,
  storedColumns,
} from "./facts.ts";
import {
  DefinitionName,
  DefinitionText,
  definitionText,
  exactType,
  looksLike,
  unmarked,
} from "@clickbox/core/exact";
import { portable } from "./portable.ts";
import { editorTokens } from "@clickbox/core/lexer";
import { readDictionary } from "@clickbox/core/dictionary";
import {
  keepSettings,
  definedViews,
  namesStateVersion,
  ordinaryParts,
  plainInvoker,
  sameDefinition,
  sameType,
  sameViewQuery,
  currentUser,
  securityOf,
  settingNames,
  storedParts,
  viewParts,
  withGlobalWith,
  withSecurity,
  withStorage,
  withoutInjected,
  type Rendering,
} from "./definition.ts";
import type { MigrationSteps } from "./source.ts";
import { withoutKeys } from "./hidden.ts";
import { creates, objectOf, storedView } from "./objects.ts";

const table = Schema.Struct({
  name: Schema.String,
  engine: Schema.String,
  sql: Schema.String,
  columns: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});
export const tables = Schema.Array(table);
// Replacing a view gives it another UUID, so that is no identity.
export const isView = (engine: string | undefined) =>
  engine !== storedView &&
  ["view", "materialized view"].includes(objectOf(engine));
export type Snapshot = typeof tables.Type;
// ClickHouse keeps the rows of such a view in a table with one of these names,
// and builds the result of a refresh in the last one.
export const hiddenTable =
  /^\.(inner\..+|(tmp\.)?inner_id\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/s;
type Row = {
  readonly name: string;
  readonly engine: string;
  readonly sql: string;
  readonly database: string;
  readonly uuid?: string | undefined;
};
/** The table with the rows of a view, if this account can see it. */
export const hiddenOf = <T extends Row>(view: Row, rows: readonly T[]) =>
  // Only a view without a UUID uses its own name. Another table can have that one.
  rows.find(
    ({ name }) =>
      name ===
      (/^[0-]*$/.test(view.uuid ?? "")
        ? ".inner." + view.name
        : ".inner_id." + view.uuid),
  );
/**
 * Someone can change the columns of the hidden table, and the view then keeps the
 * old ones. No definition has both, so stop instead of comparing one. Never show
 * the query or the columns: nothing has checked the query yet, it can hold a
 * password, and ClickHouse names a column without an alias after its expression.
 */
export const sameColumns = (
  view: string,
  shown: Snapshot[number]["columns"],
  stored: Snapshot[number]["columns"],
) =>
  JSON.stringify(shown) === JSON.stringify(stored)
    ? Effect.void
    : fault(
        view,
        "The columns of this materialized view differ from those of its internal table. Compare and repair them on the target, then try again: https://clickbox.dev/docs/existing-database#if-the-view-and-its-internal-table-have-different-columns",
      );
const fullDefinitions = Schema.Array(Schema.Struct({ sql: DefinitionText }));
/** The table that a view keeps its rows in, from its definition with UUIDs. */
export const innerUuid = (sql: string) =>
  // A quoted name can have the same text. The query comes after the clause.
  /TO INNER UUID '([0-9a-f-]{36})'/.exec(
    sql.replace(/`(?:\\[^]|[^`\\])*`/g, ""),
  )?.[1];
/**
 * A materialized view without a TO table as it really is, or nothing for any
 * other object. Its own definition misses changes to the hidden table.
 */
export const storedDefinition = Effect.fn("Schema.storedDefinition")(function* (
  db: Pick<DatabaseShape, "rows">,
  view: Row,
  rows: readonly Row[],
) {
  if (view.engine !== "MaterializedView" || !view.sql) return undefined;
  const { sql } = yield* portable(view.sql, view.database);
  if (!(yield* storedParts(sql))) return undefined;
  const hidden = hiddenOf(view, rows);
  if (!hidden?.sql)
    return yield* fault(
      view.name,
      `Cannot see the table that holds the rows of ${view.name}. Grant SHOW TABLES and SHOW COLUMNS on this database. If this account has both, the table is gone and the view cannot be read.`,
    );
  // The view knows its table by UUID. Another one with that name breaks the view.
  const [full] = yield* Schema.decodeUnknownEffect(fullDefinitions)(
    yield* db.rows(
      `SELECT ${definitionText("create_table_query")} AS sql FROM system.tables WHERE database = currentDatabase() AND name = {name:String} SETTINGS show_table_uuid_in_table_create_query_if_not_nil = 1`,
      { name: view.name },
    ),
  );
  const kept = full && innerUuid(full.sql);
  if (kept && kept !== hidden.uuid)
    return yield* fault(
      view.name,
      "Something replaced the internal table of this materialized view, so reads of the view and inserts into its source fail. Put the original table back on the target, then try again: https://clickbox.dev/docs/existing-database#if-the-internal-table-was-replaced",
    );
  return yield* withStorage(
    sql,
    (yield* portable(hidden.sql, hidden.database, hidden.engine)).sql,
  );
});
// Nothing is stored in either, so a new one with the same definition is as good.
export const hasIdentity = (engine: string | undefined) =>
  engine === storedView || objectOf(engine) === "table";
// The definition of a dictionary as it may be shown and compared. A server can
// be set to show passwords, and what it hides differs by version. So this keeps
// only what a migration could contain.
export const shownDictionary = Effect.fn("Schema.shownDictionary")(function* (
  name: string,
  sql: string,
) {
  const read = readDictionary(yield* editorTokens(sql), true);
  return "refused" in read
    ? `CREATE DICTIONARY ${name} /* not shown: it has inline credentials, or something else that Clickbox does not support */;`
    : sql;
});
const rowsSchema = Schema.Array(
  Schema.Struct({
    ...table.fields,
    database: Schema.String,
    uuid: Schema.optional(Schema.String),
    sql: DefinitionText,
    columns: Schema.Array(Schema.Tuple([DefinitionName, DefinitionText])),
  }),
);
export const readSchema = Effect.fn("Schema.read")(function* (
  db: Pick<DatabaseShape, "rows">,
  names?: ReadonlySet<string>,
  filter = true,
  identities?: Map<string, string>,
) {
  const rows = yield* Schema.decodeUnknownEffect(rowsSchema)(
    yield* db.rows(
      `SELECT database, name, engine, ${definitionText("create_table_query")} AS sql, cols AS columns, toString(uuid) AS uuid
    FROM system.tables
    ANY LEFT JOIN (
      SELECT table AS name, groupArray((${definitionText("column_name")}, ${definitionText("column_type")})) AS cols
      FROM (
        SELECT table, name AS column_name, type AS column_type
        FROM system.columns
        WHERE database = currentDatabase()
        ORDER BY table, position
      )
      GROUP BY table
    ) AS details USING name
    WHERE database = currentDatabase()
      AND is_temporary = 0
      ${names && filter ? "AND (has(JSONExtract({managed:String}, 'Array(String)'), name) OR startsWith(name, '.inner'))" : ""}
      AND name != '_clickbox_migrations'
      AND NOT (database = 'clickbox' AND name IN ('migrations','backfills'))
    ORDER BY name`,
      names && filter ? { managed: JSON.stringify([...names]) } : {},
    ),
  );
  const result: Snapshot[number][] = [];
  for (const row of rows) {
    if (names ? !names.has(row.name) : hiddenTable.test(row.name)) continue;
    if (!row.sql)
      return yield* fault(
        row.name,
        "Missing definition. Verify metadata privileges.",
      );
    const stored = yield* storedDefinition(db, row, rows);
    if (stored)
      yield* sameColumns(
        row.name,
        row.columns,
        hiddenOf(row, rows)?.columns ?? [],
      );
    const { sql, engine } = stored
      ? { sql: stored, engine: storedView }
      : yield* portable(
          row.engine === "Dictionary"
            ? yield* shownDictionary(row.name, row.sql)
            : row.sql,
          row.database,
          row.engine,
        );
    if (row.uuid && !isView(engine)) identities?.set(row.name, row.uuid);
    result.push({
      name: row.name,
      engine,
      // ClickHouse keeps an empty comment from CREATE but not from ALTER.
      sql: (yield* keepSettings(sql)).replace(/ COMMENT ''(;?)$/, "$1"),
      columns: row.columns,
    });
  }
  return result;
});
// CREATE TABLE IF NOT EXISTS changes nothing when the table exists. Leave such
// statements out, so that they do not describe the table.
export function effective(steps: MigrationSteps) {
  const existing = new Set<string>();
  return singleSteps(steps).filter((step) => {
    if (step.kind === "create") {
      if (existing.has(step.target)) return false;
      existing.add(step.target);
    }
    if (step.kind === "dropTable") existing.delete(step.target);
    if (step.kind === "renameTable" && existing.delete(step.target))
      existing.add(step.to);
    return true;
  });
}

// Local replay writes settings that no migration declared. Remove those, and
// keep the ones that a migration names itself.
export const replayed = Effect.fn("Schema.replayed")(function* (
  snapshot: Snapshot,
  steps: MigrationSteps,
) {
  const declared = new Map<string, ReadonlySet<string>>();
  const security = yield* declaredSecurity(steps);
  for (const step of effective(steps)) {
    if (step.kind === "create" || step.kind === "storedView")
      declared.set(step.target, yield* settingNames(step.sql));
    if (step.kind === "modifySetting" || step.kind === "resetSetting") {
      const { set, reset } = alteredSettings(yield* parseSql(step.sql));
      const names = new Set([...(declared.get(step.target) ?? []), ...set]);
      for (const name of reset) names.delete(name);
      declared.set(step.target, names);
    }
    if (step.kind === "renameTable") {
      const names = declared.get(step.target);
      declared.delete(step.target);
      if (names) declared.set(step.to, names);
    }
    if (step.kind === "exchangeTables")
      exchange(declared, step.target, step.to);
  }
  return yield* Effect.forEach(snapshot, (t) =>
    withoutInjected(t.sql, declared.get(t.name)).pipe(
      Effect.flatMap((sql) =>
        security.has(t.name)
          ? withSecurity(sql, security.get(t.name)!)
          : Effect.succeed(sql),
      ),
      Effect.map((sql) => ({ ...t, sql })),
    ),
  );
});
// The security clause of each view that declares one, except INVOKER, which a local replay
// leaves out. ClickHouse also records who creates a view with REFRESH. Unless the
// migration names a user, that is no part of its definition, so the clause is empty.
// Without REFRESH, a view can also have no clause, so CURRENT_USER stays there.
const declaredSecurity = Effect.fn("Schema.declaredSecurity")(function* (
  steps: MigrationSteps,
) {
  const clauses = new Map<string, string>();
  for (const step of steps) {
    if (creates(step, "view", "materialized view") || step.kind === "dropView")
      clauses.delete(step.target);
    if (!creates(step, "view", "materialized view")) continue;
    const parts = yield* securityOf(step.sql);
    if (parts?.security) clauses.set(step.target, parts.security);
    else if ("refresh" in step && step.refresh) clauses.set(step.target, "");
    else if (
      parts?.securityAt.length &&
      creates(step, "materialized view") &&
      !("unread" in parts && parts.unread)
    )
      clauses.set(step.target, currentUser);
  }
  return clauses;
});

// Follows the columns of each table. ADD COLUMN IF NOT EXISTS changes nothing
// when the column exists, so its declaration does not describe the table.
const addsNothing = Effect.fn("Schema.addsNothing")(function* (
  step: MigrationSteps[number],
  tables: Map<string, Set<string>>,
) {
  const table = tables.get(step.target);
  if (step.kind === "dropTable") tables.delete(step.target);
  if (step.kind === "renameTable" && table) {
    tables.delete(step.target);
    tables.set(step.to, table);
  }
  if (step.kind === "exchangeTables") exchange(tables, step.target, step.to);
  // An exact name goes first. Otherwise this drops the fields of a Nested column.
  if (step.kind === "dropColumn" && !table?.delete(step.column))
    for (const name of table ?? [])
      if (names(name, step.column)) table?.delete(name);
  if (step.kind === "renameColumn" && table?.delete(step.column))
    table.add(step.to);
  if (step.kind !== "create" && step.kind !== "addColumn") return false;
  const ast = yield* parseSql(step.sql);
  const declared = storedColumns(ast);
  if (step.kind === "create") tables.set(step.target, new Set(declared));
  else {
    // The name is also taken if a field of a Nested column starts with it.
    const taken = (column: string) =>
      [...(table ?? [])].some((name) => names(name, column));
    if (declaredColumns(ast).every(taken)) return true;
    for (const name of declared) table?.add(name);
  }
  return false;
});

const declaredVersions = Effect.fn("Schema.declaredVersions")(function* (
  steps: MigrationSteps,
) {
  const names = new Set<string>();
  const columns = new Map<string, Set<string>>();
  // Parsing every statement is only worth it if one can be skipped.
  const conditional = singleSteps(steps).some(
    (s) => s.kind === "addColumn" && /\bEXISTS\b/i.test(s.sql),
  );
  for (const step of effective(steps)) {
    if (conditional && (yield* addsNothing(step, columns))) continue;
    if (step.kind === "dropTable") names.delete(step.target);
    if (step.kind === "renameTable" && names.delete(step.target))
      names.add(step.to);
    if (
      step.kind === "exchangeTables" &&
      names.has(step.target) !== names.has(step.to)
    )
      for (const name of [step.target, step.to])
        if (!names.delete(name)) names.add(name);
    // Only these declare types, which a version can belong to.
    if (
      !creates(step, "table", "view", "materialized view") &&
      step.kind !== "addColumn" &&
      step.kind !== "modifyQuery"
    )
      continue;
    if (yield* namesStateVersion(step.sql)) names.add(step.target);
  }
  return names;
});

// Servers and local replay can render one definition differently. Where the
// two mean the same, give the actual object the expected text. Every later
// comparison can then stay exact.
export const align = Effect.fn("Schema.align")(function* (
  expected: Snapshot,
  actual: Snapshot,
  // The migrations that were replayed, and which snapshot they produced.
  steps: MigrationSteps,
  replayed: Rendering["replayed"] = "first",
) {
  const declared = yield* declaredVersions(steps);
  const security = yield* declaredSecurity(steps);
  return yield* Effect.forEach(actual, (found) =>
    Effect.gen(function* () {
      const declares = security.get(found.name);
      const parts =
        declares === undefined ? undefined : yield* securityOf(found.sql);
      // Someone chose NONE. Any other user is only who created the view, unless
      // the migration declares one. Then both sides need the same quotes.
      const shown =
        parts?.security !== "SQL SECURITY NONE" &&
        (declares === "" ||
          (declares === currentUser && parts?.securityAt.length))
          ? declares
          : parts?.security;
      const table =
        found.engine === "View"
          ? { ...found, sql: yield* plainInvoker(found.sql) }
          : shown === undefined
            ? found
            : { ...found, sql: yield* withSecurity(found.sql, shown) };
      const rendering: Rendering = {
        replayed,
        versions: declared.has(table.name) ? "declared" : "inferred",
      };
      const other = expected.find((t) => t.name === table.name);
      if (!other) return table;
      const types = new Map(other.columns);
      const columns = yield* Effect.forEach(table.columns, ([name, type]) =>
        Effect.gen(function* () {
          const wanted = types.get(name);
          return [
            name,
            wanted !== undefined && (yield* sameType(wanted, type, rendering))
              ? wanted
              : type,
          ] as const;
        }),
      );
      const same = yield* sameDefinition(other.sql, table.sql, rendering);
      return { ...table, columns, sql: same ? other.sql : table.sql };
    }),
  );
});

// The declared definitions as this server would show them. Nobody can see
// whether a hidden key is the same one. Compare these, and write no key from the
// migrations into a definition that came from a server.
export const asShown = (
  declared: Snapshot,
  live: Snapshot,
  // The names on the server of tables, and of columns as table.column, that are
  // about to be renamed.
  formerly: ReadonlyMap<string, string> = new Map(),
) =>
  Effect.forEach(declared, (t) => {
    const from = formerly.get(t.name) ?? t.name;
    const other = live.find(({ name }) => name === from);
    if (!other) return Effect.succeed(t);
    return Effect.map(
      withoutKeys(
        t.sql,
        other.sql,
        (column) => formerly.get(t.name + "." + column) ?? column,
      ),
      (sql) => (sql === t.sql ? t : { ...t, sql }),
    );
  });

// Without a declared column list, a view stores the types its own server
// inferred. These can differ from local replay for the same query. Accept
// them only if the server still infers exactly the stored list. A list that
// the migration declares must match as written.
export const alignLive = Effect.fn("Schema.alignLive")(function* (
  db: Pick<DatabaseShape, "rows">,
  declared: Snapshot,
  steps: MigrationSteps,
  actual: Snapshot,
) {
  const expected = yield* asShown(declared, actual);
  const inferredList = new Set<string>();
  const partsOf = (engine: string, sql: string) =>
    engine === "View" ? ordinaryParts(sql) : viewParts(sql);
  for (const step of yield* definedViews(steps))
    if (creates(step, "view", "materialized view")) {
      const engine = creates(step, "view") ? "View" : "MaterializedView";
      if ((yield* partsOf(engine, step.sql))?.columns.length === 0)
        inferredList.add(step.target);
      else inferredList.delete(step.target);
    }
  return yield* Effect.forEach(yield* align(expected, actual, steps), (view) =>
    Effect.gen(function* () {
      const other = expected.find((t) => t.name === view.name);
      if (
        !other ||
        other.sql === view.sql ||
        !inferredList.has(view.name) ||
        !isView(view.engine) ||
        other.engine !== view.engine
      )
        return view;
      const wanted = yield* partsOf(other.engine, other.sql);
      const live = yield* partsOf(view.engine, view.sql);
      // The query must match first, so only replayed SQL is ever described.
      if (
        !wanted ||
        !live ||
        !live.columns.length ||
        !(yield* sameViewQuery(wanted, live, exact)) ||
        wanted.columns.length !== live.columns.length ||
        wanted.columns.some((c, i) => c.name !== live.columns[i]!.name)
      )
        return view;
      const inferred = yield* returnedColumns(
        db,
        live.select,
        live.columns.map((c) => c.name),
      ).pipe(
        Effect.catchIf(
          (error) => !(error instanceof InvalidMigration),
          () => Effect.succeed([]),
        ),
      );
      const ordinary = view.engine === "View";
      if (!ordinary && inferred.length !== live.columns.length) return view;
      for (const [i, column] of live.columns.entries()) {
        // The query of an ordinary view that is older than a column of its table
        // returns more columns than the view.
        const now = ordinary
          ? inferred.find(([name]) => name === column.name)
          : inferred[i];
        if (
          now?.[0] !== column.name ||
          !(yield* sameType(now[1], column.type, exact))
        )
          return view;
      }
      return { ...view, sql: other.sql, columns: other.columns };
    }),
  );
});
// Why the columns in this definition of an ordinary view are outdated on the
// target. Local replay cannot tell, because a setting of the target can give the
// query other types. Pass only SQL that was replayed.
export const outdatedColumns = Effect.fn("Schema.outdatedColumns")(function* (
  db: Pick<DatabaseShape, "rows">,
  sql: string,
) {
  const view = yield* ordinaryParts(sql);
  if (!view?.columns.length) return undefined;
  return yield* outdatedColumn(
    view.columns.map((c) => [c.name, c.type]),
    yield* returnedColumns(
      db,
      view.select,
      view.columns.map((c) => c.name),
    ),
  );
});
// DESCRIBE prints a Tuple with named fields over several lines, and definitions
// have it in one. A setting would change that, but not every account may set it.
// A line break in a name or a value is escaped, so this finds none of those.
const oneLine = (type: string) =>
  type.replace(/([(,])\n */g, (_, before) => (before === "," ? ", " : "("));
const unreadable = (name: string) =>
  fault(
    name,
    `Cannot read the type of ${name}, because its name or its type contains the character \uFFFD or bytes that are not UTF-8.`,
  );
// The columns that a view with this query gets on the target. It runs nothing.
// The WITH items stand in for objects. CREATE VIEW lets nested queries see the
// WITH clause, also if the user or the query has switched that off. DESCRIBE does
// not show bytes that are not UTF-8, so give the names that the view has, and
// ask for the type of each one that looks like a returned column.
export const returnedColumns = Effect.fn("Schema.returnedColumns")(function* (
  db: Pick<DatabaseShape, "rows">,
  select: string,
  names: readonly string[],
  standIns: readonly string[] = [],
) {
  const items = standIns.length ? `WITH ${standIns.join(", ")} ` : "";
  const query = yield* withGlobalWith(select);
  const source = `${items}SELECT * FROM (${query}\n) SETTINGS enable_global_with_statement = 1`;
  const rows = yield* db
    .rows(`DESCRIBE TABLE (${source})`)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(described)));
  const returned: (readonly [string, string])[] = [];
  for (const row of rows) {
    const { name } = row;
    const type = oneLine(row.type);
    if (!(name + type).includes("\uFFFD")) {
      returned.push([name, type]);
      continue;
    }
    const similar = names.filter((known) => looksLike(known, name));
    // Text shows a name without such bytes as it is.
    const alike = similar.some((known) => unmarked(known) !== known)
      ? similar
      : similar.filter((known) => known === name);
    // The view does not have this column, so its name and type do not matter.
    if (!alike.length) returned.push([name, type]);
    const fitting: (readonly [string, string])[] = [];
    const others: string[] = [];
    for (const known of alike) {
      if (returned.some(([other]) => other === known)) continue;
      const quoted = "`" + unmarked(known.replace(/[\\`]/g, "\\$&")) + "`";
      const found = yield* exactType(db, source, quoted, type).pipe(
        Effect.catch((error) =>
          "reason" in error && error.reason === "UNKNOWN_IDENTIFIER"
            ? Effect.succeed(null)
            : unreadable(name),
        ),
      );
      if (found === null) continue;
      // Another returned column can have a name that looks the same.
      if (found === undefined) {
        others.push(known);
        continue;
      }
      fitting.push([known, found]);
    }
    const [first] = fitting;
    if (first) {
      // The text of the names cannot tell which of these types is whose.
      if (
        fitting.length > 1 &&
        rows.some((r) => looksLike(r.name, name) && oneLine(r.type) !== type)
      )
        return yield* unreadable(name);
      returned.push(first);
      continue;
    }
    if (!others.length) continue;
    // Without such a character, DESCRIBE shows the exact type.
    if (others.length > 1 || type.includes("\uFFFD"))
      return yield* unreadable(name);
    returned.push([others[0]!, type]);
  }
  return returned;
});
// Compares the columns that a view keeps with those that its query returns.
export const outdatedColumn = Effect.fn("Schema.outdatedColumn")(function* (
  kept: Snapshot[number]["columns"],
  returns: Snapshot[number]["columns"],
) {
  const now = new Map(returns);
  for (const [name, type] of kept) {
    const returned = now.get(name);
    if (returned === undefined || !(yield* sameType(returned, type, exact)))
      return `It has ${name} as ${type}, but on the target its query returns ${returned ?? "no such column"}. ClickHouse converts the values without an error, so they can be wrong.`;
  }
  return undefined;
});
// Both sides come from one server here, or from a query without types.
export const exact: Rendering = { replayed: "first", versions: "declared" };
const described = Schema.Array(
  Schema.Struct({ name: Schema.String, type: Schema.String }),
);

export function differences(expected: Snapshot, actual: Snapshot) {
  const names = new Set([...expected, ...actual].map((t) => t.name));
  return [...names].flatMap((name) => {
    const before = expected.find((t) => t.name === name),
      after = actual.find((t) => t.name === name);
    return before?.sql === after?.sql
      ? []
      : [
          {
            name,
            change: !before ? "added" : !after ? "missing" : "changed",
            before: before?.sql,
            after: after?.sql,
          },
        ];
  });
}
/** The same for definitions that a server returned. */
export const liveDifferences = (expected: Snapshot, actual: Snapshot) =>
  Effect.map(asShown(expected, actual), (shown) => differences(shown, actual));
// Native messages can hold SQL and values. Repeat only the names they give, and
// only from the start of a message, because a quoted query can contain text that
// looks like another error.
const replayFailures: readonly (readonly [RegExp, (name: string) => string])[] =
  [
    [
      /^(?:Unknown (?:expression )?(?:or function )?identifier|Missing columns:|Unknown column)[: ]+[`'"]?([\w.]+)/i,
      (name) => " " + name,
    ],
    [
      /^(?:Unknown setting|Cannot reset setting) '([^'\s]+)'/,
      (name) => " (unknown setting " + name + ")",
    ],
    [
      /^Setting '(\w+)' is readonly/,
      (name) => " (" + name + " can only be set when a table is created)",
    ],
    [
      /^Setting (`\w+` cannot be higher than the `\w+`)/,
      (names) => " (" + names.replaceAll("`", "") + ")",
    ],
    [
      /^SELECT query outputs column with name '([^']+)', which is not found in the target table/,
      (name) =>
        " (the TO table has no column " + name + ", which the view returns)",
    ],
    [
      /^Trying to modify settings for column \w+ \((.+?)\)/,
      (name) =>
        " (" +
        name +
        " is the sign or is_deleted column of the engine. ClickHouse can only change its comment, with COMMENT COLUMN)",
    ],
    [/^Unknown codec family: (\w+)/, (name) => " (unknown codec " + name + ")"],
    [
      /^Codec (\w+) is (?:experimental|in beta)/,
      (name) => " (codec " + name + " is not enabled by default)",
    ],
    [
      /^Codec '?(\w+)'? is not applicable/,
      (name) => " (codec " + name + " does not support the type of the column)",
    ],
    [
      /^(\w+) codec is not supported for/,
      (name) => " (codec " + name + " does not support the type of the column)",
    ],
    [
      /^(?:(?:Argument|Delta) value for (?=\w+ codec can be)|Compression codec (?=\w+ cannot have arguments)|Wrong modification for |(?=\w+ codec (?:can't|argument|must)))(\w+)/,
      (name) => " (invalid parameters of codec " + name + ")",
    ],
    [
      /^Compression codec (\w+)[^.]* does not compress anything/,
      (name) => " (codec " + name + " needs another one after it, such as LZ4)",
    ],
    [
      /^Bad get: has (\w+, requested \w+)/,
      (types) => " (a parameter or value has the wrong type: " + types + ")",
    ],
    [
      /^The combination of compression codecs ([\w'(), ]+) is meaningless/,
      (names) => " (codecs " + names + " cannot be combined in this order)",
    ],
    [
      /^Column\(s\) ([\w.]+(?:, [\w.]+)*) of the AggregatingMergeTree table are neither/,
      (name) =>
        " (" +
        name +
        ": AggregatingMergeTree keeps an arbitrary value of a column that is neither in ORDER BY nor an aggregate state. ClickHouse refuses this since 26.8 unless the table sets allow_dimensions_outside_sorting_key = 1, which 26.3 does not know)",
    ],
    // The message repeats the value, so a value with the same words is not a name.
    [
      /^(?:(?!while setting ')[^])*: while setting '(\w+)' to value (?:(?!while setting ')[^])*$/,
      (name) => " (invalid value of setting " + name + ")",
    ],
    // ClickHouse ends each message with the name of its error.
    [
      /\((BAD_ARGUMENTS|BAD_TTL_EXPRESSION|BAD_TYPE_OF_FIELD|DATA_TYPE_CANNOT_BE_USED_IN_KEY|ILLEGAL_PREWHERE|INCORRECT_QUERY|SETTING_CONSTRAINT_VIOLATION|SUPPORT_IS_DISABLED|SUSPICIOUS_TYPE_FOR_LOW_CARDINALITY|UNKNOWN_AGGREGATE_FUNCTION)\)\s*$/,
      (name) => " (" + name + ")",
    ],
  ];
export function replayReason(e: { reason?: string; cause: unknown }) {
  // A bare error number says less than the advice.
  const reason =
    e.reason && !/^CLICKHOUSE_ERROR_\d+$/.test(e.reason)
      ? e.reason
      : "check SQL and dependencies";
  if (!(e.cause instanceof Error)) return reason;
  const message = e.cause.message.replace(
    /^(?:Query failed: )?Code: \d+\. DB::Exception: /,
    "",
  );
  for (const [pattern, detail] of replayFailures) {
    const name = pattern.exec(message)?.[1];
    if (name) return reason + detail(name);
  }
  return reason;
}
