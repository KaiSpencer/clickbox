// Names what made validation refuse a statement. createClauses also decides:
// admission accepts a CREATE TABLE only when it finds nothing to name. The
// others run after a refusal, with admission's own predicates, so that a clause
// it accepts is not blamed.
type Node = Readonly<Record<string, unknown>>;
type Accepts = {
  readonly nodes: (value: unknown) => boolean;
};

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

function enumType(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  if (node(value).type === "EnumDataType") return text(node(value).name);
  for (const child of Object.values(value)) {
    const found = enumType(child);
    if (found) return found;
  }
  return "";
}

const columnClauses: Readonly<Record<string, string>> = {
  codec: "CODEC",
  collation: "COLLATE",
  settings: "column SETTINGS",
  statistics_desc: "STATISTICS",
};
function columns(found: Clauses, list: readonly Node[], accepts: Accepts) {
  for (const column of list) {
    const name = text(column.name);
    const type = node(column.data_type);
    if (!column.data_type) found.add("column without a type", name);
    else if (
      !["DataType", "TupleDataType"].includes(text(type.type)) ||
      !accepts.nodes(type)
    )
      found.add("type " + (enumType(type) || text(type.name)), name);
    const specifier = text(column.default_specifier);
    if (specifier && specifier !== "DEFAULT") found.add(specifier, name);
    else if (specifier && node(column.default_expression).type !== "Literal")
      found.add("non-literal DEFAULT", name);
    if (column.ttl) found.add("column TTL", name);
    for (const [key, clause] of Object.entries(columnClauses))
      if (!accepts.nodes(column[key])) found.add(clause, name);
  }
}

export function alterClauses(ast: unknown, accepts: Accepts) {
  const found = new Clauses();
  const query = node(ast);
  if (query.database) found.add("database qualifier", text(query.database));
  const commands = children(query.command_list);
  if (commands.length > 1) found.add("several ALTER actions in one statement");
  columns(
    found,
    commands.map((command) => node(command.col_decl)).filter((c) => c.type),
    accepts,
  );
  return String(found);
}

// The syntax reviewed for CREATE TABLE. New parser versions add nodes, so
// anything else is refused until someone has looked at it.
const tableNodes = new Set([
  "CreateQuery",
  "Columns definition",
  "ColumnDeclaration",
  "DataType",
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
const placement =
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

  const walk = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const current = node(value);
    const type = text(current.type);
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
    for (const child of Object.values(value)) walk(child);
  };
  walk(query.columns_list);
  walk(query.storage);
  return String(found);
}

// The names ClickHouse gives its integer types.
const integerAliases = new Map(
  Object.entries({
    Int8: "TINYINT|INT1|BYTE",
    Int16: "SMALLINT",
    Int32: "INT|INTEGER|MEDIUMINT",
    Int64: "BIGINT|SIGNED",
  }).flatMap(([type, names]) =>
    names.split("|").flatMap((name) => [
      [name, type],
      [name + " SIGNED", type],
      [name + " UNSIGNED", "U" + type],
    ]),
  ),
)
  .set("UNSIGNED", "UInt64")
  .set("BIT", "UInt64")
  .set("SET", "UInt64")
  .set("YEAR", "UInt16");
// ClickHouse stores another number, without an error, when a literal does not
// fit its integer column. Returns the type that is too small. The parser rounds
// large numbers, so the caller also passes the text.
export function wrappedDefault(column: unknown, written: string) {
  const { data_type, default_expression } = node(column);
  const literal = node(default_expression);
  return literal.type === "Literal"
    ? wraps(node(data_type), node(literal.value), written)
    : undefined;
}
function wraps(type: Node, literal: Node, written = ""): string | undefined {
  const inner = children(type.arguments);
  const name = text(type.name);
  if (/^(Nullable|LowCardinality)$/i.test(name) && inner[0])
    return wraps(inner[0], literal, written);
  const { field_type: kind, value } = literal;
  if (/^Array$/i.test(name) && kind === "Array" && inner[0]) {
    for (const item of Array.isArray(value) ? value : []) {
      const found = wraps(inner[0], node(item));
      if (found) return found;
    }
    return undefined;
  }
  const integer = integerAliases.get(name.toUpperCase()) ?? name;
  const [, sign, bits] = /^(U?Int)(\d+)$/.exec(integer) ?? [];
  if (!sign || !bits) return undefined;
  const digits = /^[+-]?\d+$/;
  let number: bigint;
  if (kind === "String") {
    // ClickHouse refuses any other text itself.
    if (!digits.test(text(value))) return undefined;
    number = BigInt(text(value).replace("+", ""));
  } else if (typeof value === "number") {
    if (digits.test(written)) number = BigInt(written.replace("+", ""));
    else if (
      kind === "Float64" ? Number.isInteger(value) : Number.isSafeInteger(value)
    )
      number = BigInt(value);
    // Not an integer, or rounded by the parser.
    else return integer;
  } else return undefined;
  const width = Number(bits);
  const kept =
    sign === "Int"
      ? BigInt.asIntN(width, number)
      : BigInt.asUintN(width, number);
  return kept === number ? undefined : integer;
}

const literalDefault = (column: Node) =>
  !column.default_specifier ||
  (column.default_specifier === "DEFAULT" &&
    node(column.default_expression).type === "Literal");

// The clauses that differ between two renderings of one table. A key, an engine
// argument or the partitioning is fixed when the table is created.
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
    if (!same(column.ttl, other.ttl)) changed.add("column TTL", name);
    if (!same(column.comment, other.comment))
      changed.add("column COMMENT", name);
    for (const [key, clause] of Object.entries(columnClauses))
      if (!same(column[key], other[key])) changed.add(clause, name);
  }
  for (const [key, clause] of [
    ["indices", "INDEX"],
    ["constraints", "CONSTRAINT"],
    ["projections", "PROJECTION"],
  ] as const) {
    const [old, next] = [children(left[key]), children(right[key])];
    for (const item of [...old, ...next]) {
      const named = (list: readonly Node[]) =>
        list.find((other) => other.name === item.name);
      if (!same(named(old), named(next))) changed.add(clause, text(item.name));
    }
  }
  if (!same(from.ttl_table, to.ttl_table)) changed.add("table TTL");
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
    if (!same(was.get(name), now.get(name))) changed.add("SETTINGS", name);
  if (!same(a.comment, b.comment)) changed.add("table COMMENT");
  return { fixed: String(fixed), changed: String(changed) };
}

const operators: Readonly<Record<string, string>> = {
  and: "AND",
  or: "OR",
  not: "NOT",
  equals: "=",
  notEquals: "!=",
  greater: ">",
  greaterOrEquals: ">=",
  less: "<",
  lessOrEquals: "<=",
  plus: "+",
  minus: "-",
  multiply: "*",
  divide: "/",
  modulo: "%",
  concat: "||",
  in: "IN",
  notIn: "NOT IN",
  like: "LIKE",
  notLike: "NOT LIKE",
  isNull: "IS NULL",
  isNotNull: "IS NOT NULL",
  arrayElement: "[]",
  tupleElement: ".",
};
const syntaxNames: Readonly<Record<string, string>> = {
  WithElement: "WITH",
  Subquery: "subquery",
  TableJoin: "JOIN",
  ArrayJoin: "ARRAY JOIN",
  SampleRatio: "SAMPLE",
  WindowDefinition: "window",
  WindowListElement: "window",
  OrderByElement: "ORDER BY",
  Asterisk: "SELECT *",
  QualifiedAsterisk: "SELECT *",
  RefreshStrategy: "REFRESH",
  NameTypePair: "type Nested",
  SetQuery: "SETTINGS",
  ColumnsRegexpMatcher: "COLUMNS",
  ColumnsListMatcher: "COLUMNS",
};

export function viewClauses(
  ast: unknown,
  accepts: {
    // Whether admission allows this node, ignoring what it contains.
    readonly node: (value: Node) => boolean;
    readonly source: (name: string) => boolean;
  },
) {
  const found = new Clauses();
  const query = node(ast);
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
    else if (!accepts.source(text(target.table_name)))
      found.add("table name", text(target.table_name));
  }
  const selects = children(node(query.select).list_of_selects);
  if (selects.length > 1) found.add("UNION");
  for (const select of selects) {
    const tables = children(select.tables);
    if (!tables.length) found.add("SELECT without a source table");
    if (tables.length > 1 && tables.every((t) => !t.array_join))
      found.add("JOIN");
  }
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
      else if (!accepts.source(text(current.name)))
        found.add("table name", text(current.name));
    } else if (type === "WithElement") {
      found.add("WITH", text(current.name));
      for (const subquery of children(current.subquery)) walk(subquery);
      return;
    } else if (type === "EnumDataType") found.add("type " + text(current.name));
    else if (type && !accepts.node(current)) {
      const name = text(current.name);
      if (type !== "Function") found.add(syntaxNames[type] ?? "syntax " + type);
      else if (current.is_operator && operators[name])
        found.add("operator " + operators[name]);
      else found.add("function", name);
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(ast);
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
      "JSON type parameters, such as max_dynamic_paths, are not supported."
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
