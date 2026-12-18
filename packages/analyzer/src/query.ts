import { insertTokens, withoutTerminator } from "@clickbox/core/wasm";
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
  if (list.length !== 1) throw Error("Expected a single SELECT");
  return list[0];
}
function name(value: unknown) {
  if (typeof value !== "string" || !value) throw Error("Expected SQL name");
  return value;
}
function kind(value: unknown) {
  return value && typeof value === "object" && "type" in value
    ? value.type
    : undefined;
}
function identifier(value: unknown, projection = false) {
  const id = node(
    value,
    "Identifier",
    "name",
    "name_parts",
    ...(projection ? ["alias"] : []),
  );
  if (
    id.name_parts !== undefined &&
    (!Array.isArray(id.name_parts) ||
      id.name_parts.length !== 2 ||
      id.name_parts.some((p) => typeof p !== "string"))
  )
    throw Error("Expected column or table.column");
  return name(id.name);
}

// Only pure, fixed-result-schema functions. In particular no table functions,
// UDFs or type arguments controlled by parameter values.
const aggregates = ["count", "sum", "avg", "min", "max", "uniqExact"];
const scalars = [
  "upper",
  "lower",
  "length",
  "concat",
  "toString",
  "toInt64",
  "toUInt64",
  "toFloat64",
  "toUInt32",
];
function addParameter(params: Fields, key: string, type: string) {
  typeOf(type);
  if (params[key] && params[key] !== type)
    throw Error("Conflicting parameter " + key);
  params[key] = type;
}

export function inspectQuery(sql: string, tree: unknown) {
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
    addParameter(params, key, type);
  }
  function expression(value: unknown, projection = false) {
    const alias =
      projection && value && typeof value === "object" && "alias" in value
        ? name(value.alias)
        : undefined;
    switch (kind(value)) {
      case "Identifier":
        identifier(value, projection);
        return;
      case "Asterisk":
        if (projection) {
          node(value, "Asterisk");
          return;
        }
        break;
      case "QualifiedAsterisk":
        if (projection) {
          identifier(node(value, "QualifiedAsterisk", "qualifier").qualifier);
          return;
        }
        break;
      case "QueryParameter":
        if (!alias)
          throw Error("Give the projected parameter a stable name with AS");
        parameter(value, true);
        return;
      case "Function": {
        const fn = node(
          value,
          "Function",
          "name",
          "arguments",
          ...(projection ? ["alias"] : []),
        );
        const functionName = name(fn.name).toLowerCase();
        const aggregate = aggregates.some(
          (f) => f.toLowerCase() === functionName,
        );
        if (
          !aggregate &&
          !scalars.some((f) => f.toLowerCase() === functionName)
        )
          throw Error("Unsupported function: " + fn.name);
        if (projection && !alias && aggregate)
          throw Error(
            "Give the aggregate " + fn.name + " a stable name with AS",
          );
        const args = node(fn.arguments, "ExpressionList", "children").children;
        if (args === undefined && functionName === "count") return;
        if (!Array.isArray(args)) throw Error("Expected arguments");
        for (const arg of args) {
          if (functionName === "count" && kind(arg) === "Asterisk")
            node(arg, "Asterisk");
          else expression(arg);
        }
        return;
      }
    }
    throw Error("Unsupported expression");
  }
  function predicate(value: unknown, join = false) {
    const op = node(value, "Function", "name", "arguments", "is_operator");
    const args = children(op.arguments);
    if (op.is_operator === true && op.name === "and") {
      for (const arg of args) predicate(arg, join);
      return;
    }
    if (op.is_operator !== true || op.name !== "equals" || args.length !== 2)
      throw Error("Expected equality predicate");
    const reversed = kind(args[0]) === "QueryParameter";
    identifier(args[reversed ? 1 : 0]);
    if (join) identifier(args[1]);
    else parameter(args[reversed ? 0 : 1]);
  }
  function subquery(value: unknown, derived = false) {
    const s = node(
      value,
      "Subquery",
      "children",
      ...(derived ? ["alias"] : []),
    );
    if (derived) name(s.alias);
    if (!Array.isArray(s.children) || s.children.length !== 1)
      throw Error("Expected one subquery");
    statement(s.children[0]);
  }
  function statement(tree: unknown) {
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
      "group_by",
      "with",
    );
    if (select.with)
      for (const item of children(select.with)) {
        const cte = node(item, "WithElement", "name", "subquery");
        name(cte.name);
        subquery(cte.subquery);
      }
    for (const [i, item] of children(
      select.tables,
      "TablesInSelectQuery",
    ).entries()) {
      const source = node(
        item,
        "TablesInSelectQueryElement",
        "table_expression",
        ...(i ? ["table_join"] : []),
      );
      const table = node(
        source.table_expression,
        "TableExpression",
        "database_and_table_name",
        "subquery",
      );
      if (table.subquery) subquery(table.subquery, true);
      else
        name(
          node(
            table.database_and_table_name,
            "TableIdentifier",
            "name",
            "alias",
          ).name,
        );
      if (i) {
        const join = node(
          source.table_join,
          "TableJoin",
          "kind",
          "on_expression",
          "using_expression_list",
        );
        if (!["INNER", "LEFT"].includes(name(join.kind)))
          throw Error("Expected INNER or LEFT JOIN");
        if (join.on_expression) predicate(join.on_expression, true);
        else
          for (const column of children(join.using_expression_list))
            identifier(column);
      }
    }
    for (const item of children(select.select)) expression(item, true);
    if (select.where) predicate(select.where);
    if (select.group_by)
      for (const item of children(select.group_by)) expression(item);
    if (select.order_by)
      for (const item of children(select.order_by))
        expression(
          node(
            item,
            "OrderByElement",
            "direction",
            "nulls_direction",
            "expression",
          ).expression,
        );
  }
  statement(tree);
  return { text: withoutTerminator(sql), params };
}

// Consume the entire statement. Only bare local identifiers and a single
// parameter tuple are allowed, including when loading without a schema.
export function inspectInsert(sql: string) {
  const tokens = insertTokens(sql);
  if (!tokens) return;
  let index = 1;
  function expect(text: string) {
    if (tokens?.[index++]?.toUpperCase() !== text)
      throw Error(
        "Expected " +
          text +
          " in INSERT INTO table (columns) VALUES ({parameter:Type})",
      );
  }
  function identifier() {
    const value = tokens?.[index++];
    if (!value || !/^[a-z_]\w*$/i.test(value))
      throw Error("Expected a bare INSERT identifier");
    return value;
  }
  expect("INTO");
  const table = identifier();
  expect("(");
  const columns = [identifier()];
  while (tokens[index] === ",") {
    index++;
    columns.push(identifier());
  }
  if (new Set(columns).size !== columns.length)
    throw Error("Duplicate INSERT column");
  expect(")");
  expect("VALUES");
  expect("(");
  const params: Fields = Object.create(null);
  const bindings = columns.map((column, i) => {
    if (tokens[index] === ")")
      throw Error("Missing INSERT value for " + column);
    if (i) expect(",");
    expect("{");
    const key = identifier();
    if (key === "__proto__") throw Error("Invalid parameter name");
    expect(":");
    const type = identifier();
    addParameter(params, key, type);
    expect("}");
    return { column, type };
  });
  if (tokens[index] === ",") throw Error("More INSERT values than columns");
  expect(")");
  if (index !== tokens.length)
    throw Error("Expected one INSERT row and no trailing SQL");
  return { table, bindings, params, text: withoutTerminator(sql) };
}
