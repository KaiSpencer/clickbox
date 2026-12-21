// Names what made validation refuse a statement. Runs only after a refusal and
// never decides a verdict. Admission passes in its own predicates so that a
// clause it accepts is not blamed.
type Node = Readonly<Record<string, unknown>>;
type Accepts = {
  readonly nodes: (value: unknown) => boolean;
  readonly engines: readonly string[];
  readonly key: (value: unknown) => boolean;
  readonly partition: (value: unknown) => boolean;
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

export function tableClauses(ast: unknown, accepts: Accepts) {
  const found = new Clauses();
  const query = node(ast);
  if (query.database) found.add("database qualifier", text(query.database));
  if (query.type === "AlterQuery") {
    const commands = children(query.command_list);
    if (commands.length > 1)
      found.add("several ALTER actions in one statement");
    columns(
      found,
      commands.map((command) => node(command.col_decl)).filter((c) => c.type),
      accepts,
    );
    return String(found);
  }
  if (query.as_table_function)
    found.add("AS table function", text(node(query.as_table_function).name));
  if (query.as_table)
    found.add(
      query.is_clone_as ? "CLONE AS" : "AS table",
      text(query.as_table),
    );
  if (query.select) found.add("AS SELECT");
  const list = node(query.columns_list);
  if (
    !list.columns &&
    !query.as_table_function &&
    !query.as_table &&
    !query.select
  )
    found.add("table without a column list");
  columns(found, children(list.columns), accepts);
  for (const [key, clause] of [
    ["indices", "INDEX"],
    ["constraints", "CONSTRAINT"],
    ["projections", "PROJECTION"],
  ] as const)
    for (const item of children(list[key]))
      if (!accepts.nodes(item)) found.add(clause, text(item.name));

  const storage = node(query.storage);
  const engine = node(storage.engine);
  if (!storage.engine) {
    if (!query.as_table_function && !query.as_table)
      found.add("table without an ENGINE");
  } else if (!accepts.engines.includes(text(engine.name)))
    found.add("ENGINE " + text(engine.name));
  else {
    const args = children(engine.arguments);
    if (
      args.length > 1 ||
      (args.length === 1 &&
        (engine.name !== "ReplacingMergeTree" ||
          args[0]!.type !== "Identifier"))
    )
      found.add("ENGINE arguments", text(engine.name));
  }
  if (storage.order_by && !accepts.key(storage.order_by))
    found.add("ORDER BY expression");
  if (storage.primary_key && !accepts.key(storage.primary_key))
    found.add("PRIMARY KEY expression");
  if (storage.partition_by && !accepts.partition(storage.partition_by))
    found.add("PARTITION BY expression");
  if (storage.sample_by) found.add("SAMPLE BY");
  if (storage.ttl_table) found.add("table TTL");
  return String(found);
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
const viewNodes: Readonly<Record<string, string>> = {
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
      if (type !== "Function") found.add(viewNodes[type] ?? "syntax " + type);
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
  if (message.includes("'ASTObjectTypeArgument'"))
    return (
      unsupported +
      "JSON type parameters, such as max_dynamic_paths, are not supported."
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
