import { withoutTerminator } from "@clickbox/core/wasm";
import { typeOf, type Fields } from "clickbox/sql";

// Decode only the AST positions whose output names and bindings we understand.
// Reject new upstream clauses until their effect on analysis is known.
function node(value: unknown, type: string, ...keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    !("type" in value) ||
    value.type !== type
  )
    throw Error("Expected " + type);
  for (const key of Object.keys(value))
    if (key !== "type" && !keys.includes(key))
      throw Error("Unsupported SQL clause: " + key);
  return value as Record<string, unknown>;
}
function children(value: unknown, type = "ExpressionList"): unknown[] {
  const { children } = node(value, type, "children");
  if (!Array.isArray(children) || !children.length)
    throw Error("Empty " + type);
  return children;
}
function single(value: unknown, type?: string) {
  const list = children(value, type);
  if (list.length !== 1) throw Error("Expected one SELECT from one table");
  return list[0];
}
function name(value: unknown) {
  if (typeof value !== "string" || !value) throw Error("Expected SQL name");
  return value;
}
function identifier(value: unknown) {
  return name(node(value, "Identifier", "name").name);
}
type Column =
  | { kind: "column"; name: string; alias?: string }
  | { kind: "star" }
  | { kind: "parameter"; name: string; alias: string };
type Predicate = { column: string; parameter: string };
export function inspectQuery(sql: string, tree: unknown) {
  const root = node(
    tree,
    "SelectWithUnionQuery",
    "union_mode",
    "list_of_selects",
    "is_outfile_append",
    "is_outfile_truncate",
    "is_into_outfile_with_stdout",
  );
  if (
    root.is_outfile_append ||
    root.is_outfile_truncate ||
    root.is_into_outfile_with_stdout
  )
    throw Error("Unsupported output");
  const select = node(
    single(root.list_of_selects),
    "SelectQuery",
    "select",
    "tables",
    "where",
    "order_by",
  );
  const source = node(
    single(select.tables, "TablesInSelectQuery"),
    "TablesInSelectQueryElement",
    "table_expression",
  );
  const table = node(
    source.table_expression,
    "TableExpression",
    "database_and_table_name",
  );
  const from = name(
    node(table.database_and_table_name, "TableIdentifier", "name").name,
  );
  const params: Fields = Object.create(null);
  function parameter(value: unknown, projection = false) {
    const p = node(
      value,
      "QueryParameter",
      "name",
      "param_type",
      ...(projection ? ["alias"] : []),
    );
    const key = name(p.name),
      type = name(p.param_type);
    typeOf(type);
    if (params[key] && params[key] !== type)
      throw Error("Conflicting parameter " + key);
    params[key] = type;
    return key;
  }
  const columns = children(select.select).map((value): Column => {
    if (value && typeof value === "object" && "type" in value) {
      if (value.type === "Asterisk") {
        node(value, "Asterisk");
        return { kind: "star" };
      }
      if (value.type === "QueryParameter") {
        if (!("alias" in value))
          throw Error("Give the projected parameter a stable name with AS");
        return {
          kind: "parameter",
          name: parameter(value, true),
          alias: name(value.alias),
        };
      }
    }
    const col = node(value, "Identifier", "name", "alias");
    return {
      kind: "column",
      name: name(col.name),
      alias: col.alias === undefined ? undefined : name(col.alias),
    };
  });
  function predicates(value: unknown): Predicate[] {
    const op = node(value, "Function", "name", "arguments", "is_operator");
    const args = children(op.arguments);
    if (op.is_operator === true && op.name === "and")
      return args.flatMap(predicates);
    if (op.is_operator !== true || op.name !== "equals" || args.length !== 2)
      throw Error("Expected equality predicate");
    const left = args[0];
    const reversed = Boolean(
      left &&
      typeof left === "object" &&
      "type" in left &&
      left.type === "QueryParameter",
    );
    return [
      {
        column: identifier(args[reversed ? 1 : 0]),
        parameter: parameter(args[reversed ? 0 : 1]),
      },
    ];
  }
  const where = select.where ? predicates(select.where) : [];
  const orderBy = select.order_by
    ? children(select.order_by).map((item) =>
        identifier(
          node(
            item,
            "OrderByElement",
            "direction",
            "nulls_direction",
            "expression",
          ).expression,
        ),
      )
    : [];
  return {
    text: withoutTerminator(sql),
    params,
    from,
    columns,
    where,
    orderBy,
  };
}
