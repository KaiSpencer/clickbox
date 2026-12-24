// Names what made validation refuse a statement. createClauses and viewClauses
// also decide: admission accepts a CREATE only when they find nothing to name.
import { alteredSettings, sourceClauses } from "./facts.ts";

type Node = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);
const node = (value: unknown): Node => (isNode(value) ? value : {});
const text = (value: unknown) => (typeof value === "string" ? value : "");
const children = (value: unknown): readonly Node[] => {
  const list = node(value).children;
  return Array.isArray(list) ? list.filter(isNode) : [];
};

// One entry per clause, with the first few names that use it.
class Clauses {
  readonly #found = new Map<string, Set<string>>();
  add(clause: string, name = "") {
    const names = this.#found.get(clause) ?? new Set();
    if (name) names.add(name);
    this.#found.set(clause, names);
  }
  toString() {
    return [...this.#found]
      .map(([clause, set]) => {
        const names = [...set];
        if (!names.length) return clause;
        const more = names.length - 3;
        return `${clause} (${names.slice(0, 3).join(", ")}${more > 0 ? ` and ${more} more` : ""})`;
      })
      .join(", ");
  }
}

const columnClauses: Readonly<Record<string, string>> = {
  codec: "CODEC",
  collation: "COLLATE",
  settings: "column SETTINGS",
  statistics_desc: "STATISTICS",
};
// Servers refuse to change these on an existing table. Replay accepts some of
// them, and finds any others.
const fixedSettings = new Set([
  "index_granularity",
  "index_granularity_bytes",
  "enable_mixed_granularity_parts",
  "enable_block_number_column",
  "enable_block_offset_column",
  "escape_index_filenames",
]);
export function alterClauses(ast: unknown) {
  const found = new Clauses();
  const query = node(ast);
  if (query.database) found.add("database qualifier", text(query.database));
  const commands = children(query.command_list);
  if (commands.length > 1) found.add("several ALTER actions in one statement");
  const { set, reset } = alteredSettings(ast);
  for (const name of reset)
    if (placement.test(name)) found.add("SETTINGS", name);
  for (const name of [...set, ...reset])
    if (fixedSettings.has(name))
      found.add("SETTINGS that only a new table can have", name);
  for (const command of commands) {
    tableSyntax(found, command.index_decl);
    tableSyntax(found, command.projection_decl);
    tableSyntax(found, command.ttl);
    tableSyntax(found, command.settings_changes);
    // ClickHouse accepts both of these, and then does nothing.
    const { default_settings, query_parameters } = node(
      command.settings_changes,
    );
    for (const name of Array.isArray(default_settings) ? default_settings : [])
      found.add("SETTING = DEFAULT instead of RESET SETTING", text(name));
    if (query_parameters) found.add("SETTING param_*");
    if (command.refresh) refreshClauses(found, command.refresh);
    const column = node(command.col_decl);
    if (!column.type) continue;
    if (command.command_type === "MODIFY_COLUMN") {
      // The codec, the comment or the TTL can change here. A TTL is reviewed on
      // its own, because it deletes values. The rest would change without a word.
      const name = text(column.name);
      if (command.first || command.column) found.add("a new position", name);
      const known = column.ttl ? ["ttl"] : ["codec", "comment"];
      for (const [key, value] of Object.entries(column))
        if (["codec", "comment"].includes(key) && column.ttl)
          found.add(key.toUpperCase() + " and TTL in one statement", name);
        else if (value && !["type", "name", ...known].includes(key))
          found.add(
            columnClauses[key] ?? key.replaceAll("_", " ").toUpperCase(),
            name,
          );
    }
    if (!column.data_type && command.command_type === "ADD_COLUMN")
      found.add("column without a type", text(column.name));
    // Before 26.8 ClickHouse ignores these instead of refusing them.
    if (column.primary_key_specifier)
      found.add("PRIMARY KEY", text(column.name));
    if (column.collation) found.add("COLLATE", text(column.name));
    tableSyntax(found, column);
  }
  return String(found);
}

// The syntax reviewed for CREATE TABLE. New parser versions add nodes, so
// anything else is refused until someone has looked at it.
const tableNodes = new Set([
  "CreateQuery",
  "Columns definition",
  "ColumnDeclaration",
  "DataType",
  "ObjectTypeArgument",
  "ObjectTypedPathArgument",
  "TupleDataType",
  "EnumDataType",
  "NameTypePair",
  "ExpressionList",
  "Identifier",
  "Literal",
  "Function",
  "Collation",
  "IndexDeclaration",
  "ConstraintDeclaration",
  "ProjectionDeclaration",
  "ProjectionSelectQuery",
  "OrderByElement",
  "Asterisk",
  "Storage",
  "StorageOrderByElement",
  "TTLElement",
  "Assignment",
  "SetQuery",
]);
// These choose where a table keeps its data, or how servers share it. That is
// configured on each server, so replay cannot check it. A disk can also be
// defined inline, with a path or a URL and credentials.
export const placement =
  /^(disk|table_disk|storage_policy|search_orphaned_parts_disks|remote_fs_\w+|\w*zero_copy\w*|\w*zookeeper\w*)$/i;
const storageClauses = new Set([
  "type",
  "engine",
  "partition_by",
  "primary_key",
  "order_by",
  "sample_by",
  "ttl_table",
  "settings",
]);
const membership = /^(global)?(not)?(null)?in(ignoreset)?$/i;
const plainArgument = (value: Node) =>
  value.type === "Identifier" ||
  (value.type === "Function" &&
    value.name === "tuple" &&
    children(value.arguments).every((c) => c.type === "Identifier"));

// Refuses syntax inside a table definition that has not been reviewed.
function tableSyntax(found: Clauses, part: unknown) {
  const walk = (value: unknown, clause = "an expression") => {
    if (!value || typeof value !== "object") return;
    const current = node(value);
    const type = text(current.type);
    // ClickHouse can create a constraint with either, and then refuse inserts.
    if (type === "ProjectionDeclaration") clause = "";
    if (type === "ConstraintDeclaration")
      clause = "CONSTRAINT " + text(current.name);
    if (type === "Asterisk" && clause) found.add("* in " + clause);
    if (current.is_window_function) {
      found.add("window function in " + (clause || "PROJECTION"));
      return;
    }
    if (type === "TTLElement" && current.mode === "MOVE")
      found.add(
        "TTL TO " + text(current.destination_type),
        text(current.destination_name),
      );
    if (type === "SetQuery") {
      const changes = Array.isArray(current.changes) ? current.changes : [];
      for (const { name } of changes.map(node))
        if (placement.test(text(name))) found.add("SETTINGS", text(name));
    }
    if (type === "Function" && membership.test(text(current.name))) {
      const right = children(current.arguments)[1];
      if (right?.type === "Identifier") found.add("table or column after IN");
    }
    if (type && !tableNodes.has(type)) {
      found.add(
        syntaxNames[type] ?? "syntax " + type,
        type === "WithElement" ? text(current.name) : "",
      );
      return;
    }
    for (const child of Object.values(value)) walk(child, clause);
  };
  walk(part);
}

export function createClauses(ast: unknown, engines: readonly string[]) {
  const found = new Clauses();
  const query = node(ast);
  if (query.database) found.add("database qualifier", text(query.database));
  if (query.has_uuid) found.add("UUID");
  if (query.as_table_function)
    found.add("AS table function", text(node(query.as_table_function).name));
  if (query.as_table)
    found.add(
      query.is_clone_as ? "CLONE AS" : "AS table",
      text(query.as_table),
    );
  if (query.select) found.add("AS SELECT");
  const copies = query.as_table_function || query.as_table || query.select;
  const list = node(query.columns_list);
  if (!children(list.columns).length && !copies)
    found.add("table without a column list");
  const storage = node(query.storage);
  const engine = node(storage.engine);
  if (!storage.engine) {
    if (!copies) found.add("table without an ENGINE");
  } else if (!engines.includes(text(engine.name)))
    found.add("ENGINE " + text(engine.name));
  else if (!children(engine.arguments).every(plainArgument))
    found.add("ENGINE arguments", text(engine.name));
  for (const key of Object.keys(storage))
    if (!storageClauses.has(key))
      found.add(key.replaceAll("_", " ").toUpperCase());
  if (query.targets) found.add("TO");
  if (query.settings_ast) found.add("second SETTINGS clause");

  tableSyntax(found, query.columns_list);
  tableSyntax(found, query.storage);
  return String(found);
}

const literalDefault = (column: Node) =>
  !column.default_specifier ||
  (column.default_specifier === "DEFAULT" &&
    node(column.default_expression).type === "Literal");

// The clauses that differ between two renderings of one table. A key, an engine
// argument, the partitioning or one of a few settings is fixed when the table is created.
export function changedClauses(before: unknown, after: unknown) {
  const fixed = new Clauses();
  const changed = new Clauses();
  const [a, b] = [node(before), node(after)];
  const same = (x: unknown, y: unknown) =>
    JSON.stringify(x) === JSON.stringify(y);
  const [from, to] = [node(a.storage), node(b.storage)];
  for (const [key, clause] of [
    ["engine", "ENGINE arguments"],
    ["order_by", "ORDER BY"],
    ["primary_key", "PRIMARY KEY"],
    ["partition_by", "PARTITION BY"],
    ["sample_by", "SAMPLE BY"],
  ] as const)
    if (!same(from[key], to[key])) fixed.add(clause);
  const [left, right] = [node(a.columns_list), node(b.columns_list)];
  const others = new Map(children(right.columns).map((c) => [c.name, c]));
  for (const column of children(left.columns)) {
    const other = others.get(column.name);
    if (!other) continue;
    const name = text(column.name);
    // Generation can already change one literal DEFAULT to another.
    if (
      ![column, other].every(literalDefault) &&
      (!same(column.default_specifier, other.default_specifier) ||
        !same(column.default_expression, other.default_expression))
    )
      for (const { default_specifier } of [column, other])
        if (default_specifier) changed.add(text(default_specifier), name);
    for (const [key, clause] of Object.entries(columnClauses))
      if (key !== "codec" && !same(column[key], other[key]))
        changed.add(clause, name);
  }
  const [old, next] = [left, right].map((list) => children(list.constraints));
  for (const item of [...old!, ...next!]) {
    const named = (list: readonly Node[]) =>
      list.find((other) => other.name === item.name);
    if (!same(named(old!), named(next!)))
      changed.add("CONSTRAINT", text(item.name));
  }
  const settings = (value: unknown) => {
    const list = node(value).changes;
    return new Map(
      (Array.isArray(list) ? list.map(node) : []).map((c) => [
        text(c.name),
        c.value,
      ]),
    );
  };
  const [was, now] = [settings(from.settings), settings(to.settings)];
  for (const name of new Set([...was.keys(), ...now.keys()]))
    if (fixedSettings.has(name) && !same(was.get(name), now.get(name)))
      fixed.add("SETTINGS", name);
  return { fixed: String(fixed), changed: String(changed) };
}

const syntaxNames: Readonly<Record<string, string>> = {
  WithElement: "WITH",
  Subquery: "subquery",
  RefreshStrategy: "REFRESH",
  Storage: "ENGINE",
  SetQuery: "SETTINGS",
  ColumnsRegexpMatcher: "COLUMNS",
  ColumnsListMatcher: "COLUMNS",
  ColumnsExceptTransformer: "SELECT * EXCEPT",
  ColumnsReplaceTransformer: "SELECT * REPLACE",
  ColumnsApplyTransformer: "SELECT * APPLY",
};

// The syntax reviewed for a materialized view. Functions are allowed unless
// they reach outside the database, which is checked for every statement.
const viewNodes = new Set([
  "CreateQuery",
  "ViewTargets",
  "SQLSecurity",
  "UserNameWithHost",
  "Columns definition",
  "ColumnDeclaration",
  "DataType",
  "ObjectTypeArgument",
  "ObjectTypedPathArgument",
  "TupleDataType",
  "EnumDataType",
  "NameTypePair",
  "SelectWithUnionQuery",
  "SelectIntersectExceptQuery",
  "ExpressionList",
  "SelectQuery",
  "WithElement",
  "Subquery",
  "TablesInSelectQuery",
  "TablesInSelectQueryElement",
  "TableExpression",
  "TableIdentifier",
  "TableJoin",
  "ArrayJoin",
  "SampleRatio",
  "WindowListElement",
  "WindowDefinition",
  "OrderByElement",
  "Asterisk",
  "QualifiedAsterisk",
  "Identifier",
  "Literal",
  "Function",
]);

const refreshSettings =
  /^refresh_(retries|retry_initial_backoff_ms|retry_max_backoff_ms)$/;
function refreshClauses(found: Clauses, strategy: unknown) {
  const refresh = node(strategy);
  const { changes, default_settings, query_parameters } = node(
    refresh.settings,
  );
  for (const name of Array.isArray(default_settings) ? default_settings : [])
    found.add("REFRESH SETTINGS with DEFAULT", text(name));
  if (query_parameters) found.add("REFRESH SETTINGS", "param_*");
  for (const change of Array.isArray(changes) ? changes.map(node) : [])
    if (!refreshSettings.test(text(change.name)))
      found.add("REFRESH SETTINGS", text(change.name));
  const views = children(refresh.dependencies);
  // Older servers refuse it.
  if (views.length && refresh.schedule_kind === "AFTER")
    found.add("DEPENDS ON with REFRESH AFTER");
  for (const { name_parts } of views)
    if (Array.isArray(name_parts) && name_parts.length > 1)
      found.add("database qualifier", text(name_parts[0]));
}

// What any view may not contain, among the syntax reviewed for its kind.
function viewSyntax(
  found: Clauses,
  query: unknown,
  nodes: ReadonlySet<string>,
  local: (name: string) => boolean,
) {
  const walk = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const current = node(value);
    const type = text(current.type);
    if (current.table_function) {
      // Arguments can hold credentials. Name the function only.
      found.add("table function", text(node(current.table_function).name));
      return;
    }
    if (type === "TableIdentifier") {
      const parts = current.name_parts;
      if (Array.isArray(parts) && parts.length > 1)
        found.add("database qualifier", text(parts[0]));
      else if (!local(text(current.name)))
        found.add("table name", text(current.name));
    } else if (type && type !== "ColumnsTransformerList" && !nodes.has(type)) {
      const changes = Array.isArray(current.changes) ? current.changes : [];
      const names = changes.map((change) => text(node(change).name));
      for (const name of names.length ? names : [""])
        found.add(syntaxNames[type] ?? "syntax " + type, name);
      return;
    }
    if (current.recursive_with) found.add("WITH RECURSIVE");
    for (const child of Object.values(value)) walk(child);
  };
  walk(query);
  // default.s.id can name a column of s in a database, or a field of column s
  // in a table called default. ClickHouse decides by its current database, so
  // refuse both.
  const tables = new Set<string>();
  const qualified: (readonly string[])[] = [];
  const collect = (value: unknown, star = false) => {
    if (!value || typeof value !== "object") return;
    const { type, name, name_parts } = node(value);
    if (type === "TableIdentifier") tables.add(text(name));
    if (type === "Identifier" && Array.isArray(name_parts))
      if (name_parts.length > (star ? 1 : 2))
        qualified.push(name_parts.map(text));
    for (const child of Object.values(value))
      collect(child, type === "QualifiedAsterisk");
  };
  collect(node(query).select);
  for (const [database, table] of qualified)
    if (tables.has(table!)) found.add("database qualifier", database);
}

// An ordinary view only runs when someone reads it, so it can use more.
const ordinaryNodes = new Set([
  ...viewNodes,
  "SetQuery",
  "ColumnsRegexpMatcher",
  "ColumnsListMatcher",
  "QualifiedColumnsRegexpMatcher",
  "QualifiedColumnsListMatcher",
  "ColumnsExceptTransformer",
  "ColumnsReplaceTransformer",
  "ColumnsReplaceTransformerReplacement",
  "ColumnsApplyTransformer",
]);
// These name tables and columns in a string.
const hiddenFilters = /^additional_(table_filters|result_filter)$/;
export function ordinaryClauses(
  ast: unknown,
  local: (name: string) => boolean,
) {
  const found = new Clauses();
  const query = node(ast);
  if (query.database) found.add("database qualifier", text(query.database));
  if (query.has_uuid) found.add("UUID");
  if (query.sql_security) found.add("DEFINER and SQL SECURITY on a view");
  if (query.format_ast) found.add("FORMAT");
  if (query.aliases_list) found.add("column names without types");
  const { columns, ...others } = node(query.columns_list);
  for (const [key, value] of Object.entries(others))
    if (key !== "type" && value) found.add(key + " in a view");
  for (const column of children(columns)) {
    if (!column.data_type)
      found.add("column names without types", text(column.name));
    for (const [key, value] of Object.entries(column))
      if (value && !["type", "name", "data_type"].includes(key))
        found.add("column clauses in a view", text(column.name));
  }
  const settings = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const current = node(value);
    if (current.type === "QueryParameter")
      found.add("query parameters", text(current.name));
    if (current.type === "SetQuery") {
      const { changes, default_settings, query_parameters } = current;
      for (const { name } of Array.isArray(changes) ? changes.map(node) : [])
        if (hiddenFilters.test(text(name))) found.add("SETTINGS", text(name));
      for (const name of Array.isArray(default_settings)
        ? default_settings
        : [])
        found.add("SETTINGS with DEFAULT", text(name));
      if (query_parameters) found.add("SETTINGS", "param_*");
    }
    for (const child of Object.values(value)) settings(child);
  };
  settings(query.select);
  viewSyntax(found, query, ordinaryNodes, local);
  return String(found);
}

// A materialized view without a TO table: the columns and the engine of a table,
// and the query of a view.
export function storedClauses(
  ast: unknown,
  engines: readonly string[],
  local: (name: string) => boolean,
) {
  const { targets, columns_list, select, ...view } = node(ast);
  const [target] = children({ children: node(targets).targets });
  return [
    createClauses(
      {
        database: view.database,
        has_uuid: view.has_uuid,
        columns_list,
        storage: target?.inner_engine,
      },
      engines,
    ),
    viewClauses({ ...view, database: undefined, select }, local),
  ]
    .filter(Boolean)
    .join(", ");
}

export function viewClauses(ast: unknown, local: (name: string) => boolean) {
  const found = new Clauses();
  const { refresh_strategy: refresh, ...query } = node(ast);
  if (refresh) refreshClauses(found, refresh);
  if (query.database) found.add("database qualifier", text(query.database));
  if (query.is_populate) found.add("POPULATE");
  const security = node(query.sql_security);
  if (security.security_type === "INVOKER") found.add("SQL SECURITY INVOKER");
  const definer = node(security.definer);
  if (
    security.definer &&
    (definer.host_pattern || node(definer.username).type !== "Identifier")
  )
    found.add("quoted DEFINER or DEFINER with a host");
  const targets = node(query.targets).targets;
  for (const target of Array.isArray(targets) ? targets.map(node) : []) {
    if (target.table_database)
      found.add("database qualifier", text(target.table_database));
    else if (!local(text(target.table_name)))
      found.add("table name", text(target.table_name));
  }
  const selects = children(node(query.select).list_of_selects);
  const clauses = new Set(sourceClauses(query.select));
  // A refresh reads the stored table.
  if (refresh)
    for (const clause of ["FINAL", "SAMPLE", "PREWHERE"])
      clauses.delete(clause);
  if (selects.length > 1 && !clauses.has("INTERSECT") && !clauses.has("EXCEPT"))
    found.add("UNION");
  for (const clause of clauses) found.add(clause);
  for (const select of selects)
    if (!children(select.tables).length)
      found.add("SELECT without a source table");
  viewSyntax(found, query, viewNodes, local);
  return String(found);
}

// The parser quotes the SQL around an error, which can hold a password from an
// engine or table function. Say where it stopped, and repeat only text that
// the parser itself wrote.
export function syntaxError(
  sql: string,
  error: { readonly message: string; readonly start: number },
  unsupported: string,
) {
  const { message, start } = error;
  if (message.startsWith("Stack size too large"))
    return (
      unsupported +
      "The SQL parser ran out of stack. Shorten long operator chains or reduce nested subqueries."
    );
  if (message.includes("Not a valid unsigned integer"))
    return (
      unsupported +
      "The SQL parser cannot represent whole numbers of 2^64 or more."
    );
  if (message.includes("'ASTObjectTypeArgument'"))
    return (
      unsupported +
      "Clickbox cannot read the parameters of a JSON type in this statement."
    );
  if (message.includes("CustomType_('AST'"))
    return (
      unsupported +
      "A setting whose value is a call, such as disk(...), is not supported."
    );
  if (!message.includes("Syntax error")) {
    const syntax =
      /type '(?:AST)?(\w+)' does not support JSON serialization/.exec(message);
    return (
      unsupported +
      "The SQL parser cannot represent this statement" +
      (syntax ? " (" + syntax[1] + ")" : "") +
      "."
    );
  }
  const before = Buffer.from(sql).subarray(0, start).toString().split("\n");
  const position =
    "line " + before.length + ", column " + (before.at(-1)!.length + 1);
  const cause =
    /^([A-Z][a-z -]+ is not closed|Unrecognized token): Syntax error/.exec(
      message,
    )?.[1] ??
    (/Unmatched parentheses: '.' at position \d+ [a-z ]+\.$/.test(message)
      ? "Unmatched parentheses"
      : undefined);
  // The list of expected tokens follows the quoted SQL.
  const expected = sql.includes("Expected one of")
    ? undefined
    : / Expected one of: ([\w ,-]+)$/.exec(message)?.[1];
  return (
    "Syntax error at " +
    position +
    ". " +
    (cause ? cause + "." : expected ? "Expected one of: " + expected + "." : "")
  ).trim();
}
