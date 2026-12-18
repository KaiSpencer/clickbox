import { Parser } from "@clickbox/core/wasm";
import { typeOf, type Fields } from "clickbox/sql";

// ClickHouse owns syntax. Only admit AST fields supported by the analysis sandbox.
const allowed: Record<string, string[]> = {
  SelectWithUnionQuery: [
    "union_mode",
    "list_of_selects",
    "is_outfile_append",
    "is_outfile_truncate",
    "is_into_outfile_with_stdout",
  ],
  SelectQuery: ["select", "tables", "where", "order_by"],
  ExpressionList: ["children"],
  TablesInSelectQuery: ["children"],
  TablesInSelectQueryElement: ["table_expression"],
  TableExpression: ["database_and_table_name"],
  TableIdentifier: ["name", "alias"],
  Identifier: ["name", "alias", "name_parts"],
  Asterisk: [],
  OrderByElement: ["direction", "nulls_direction", "expression"],
  Function: ["name", "arguments", "is_operator"],
  QueryParameter: ["name", "param_type"],
};

export function inspectQuery(sql: string, tree: unknown) {
  const params: Fields = Object.create(null);
  let selects = 0;
  let tables = 0;
  function visit(value: unknown) {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    const kind = node.type;
    if (typeof kind !== "string" || !Object.hasOwn(allowed, kind))
      throw Error("Unsupported SQL expression: " + String(kind));
    if (kind === "SelectQuery") selects++;
    if (kind === "TableIdentifier") tables++;
    if (
      kind === "Function" &&
      (!node.is_operator || !["equals", "and"].includes(String(node.name)))
    )
      throw Error("Unsupported SQL function");
    if (kind === "QueryParameter") {
      const { name, param_type: type } = node;
      if (typeof name !== "string" || typeof type !== "string")
        throw Error("Invalid query parameter");
      typeOf(type);
      if (params[name] && params[name] !== type)
        throw Error("Conflicting parameter " + name);
      params[name] = type;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "type") continue;
      if (
        !allowed[kind]!.includes(key) ||
        (child === true && key !== "is_operator")
      )
        throw Error("Unsupported SQL clause: " + key);
      visit(child);
    }
  }
  visit(tree);
  if (selects !== 1 || tables !== 1)
    throw Error("Expected one SELECT from one table");
  // Both SQL suffixes start on a new line. Only a possible terminator
  // needs the formatter, which would otherwise parse the statement again.
  if (!sql.includes(";")) return { text: sql, params };
  const { sql: text, error } = Parser.format(sql);
  if (!text) throw Error(error?.message ?? "Cannot format query");
  return { text, params };
}
