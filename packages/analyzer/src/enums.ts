import { definition, hasEnum } from "clickbox/sql";

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] =>
  isNode(value) && Array.isArray(value.children) ? value.children : [];

// These give the same answer for a name as an Enum and as text.
const byName =
  /^(?:equals|notEquals|is(?:Not)?DistinctFrom|(?:global)?(?:not)?in|hasAll|hasAny|isNull|isNotNull|empty|notEmpty|length|toString)$/i;
const isText = (type: unknown) =>
  typeof type === "string" &&
  type.replace(/\b(?:Array|LowCardinality|Nullable)\(|[)\s]/g, "") === "String";

// Clickbox sends an Enum parameter as text, so that it matches by name. Other
// expressions can tell the two apart: `<` compares numbers for an Enum and
// letters for text. Refuse those instead of changing what the query means.
export function checkEnums(tree: unknown) {
  const aliases = new Map<string, string>();
  function parameter(node: Node): string | undefined {
    if (node.type === "QueryParameter")
      return hasEnum(definition(String(node.param_type)))
        ? String(node.name)
        : undefined;
    if (node.type === "Identifier") return aliases.get(String(node.name));
  }
  // An alias can also name an array or tuple that holds the parameter.
  function holds(node: Node): string | undefined {
    if (
      node.type !== "Function" ||
      !/^(?:tuple|array)$/i.test(String(node.name))
    )
      return parameter(node);
    for (const item of list(node.arguments)) {
      const name = isNode(item) && holds(item);
      if (name) return name;
    }
  }
  // An alias of an alias can come before the one it refers to.
  function collect(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    let found = false;
    if (isNode(value) && typeof value.alias === "string") {
      const name = holds(value);
      if (name && !aliases.has(value.alias)) {
        aliases.set(value.alias, name);
        found = true;
      }
    }
    for (const child of Object.values(value)) found = collect(child) || found;
    return found;
  }
  while (collect(tree));

  function visit(value: unknown, allowed: boolean, outer: boolean) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, allowed, outer);
      return;
    }
    if (!isNode(value)) return;
    const name = parameter(value);
    if (name) {
      if (!allowed)
        throw Error(
          `Enum parameter ${name} can only be selected by the outer query, or compared by name with =, !=, IN or has(column, …). Use column IN {…} instead of has({…}, column). For any other use, convert it to text with toString() or CAST(… AS Array(String))`,
        );
      return;
    }
    if (value.type === "Function") {
      const fn = String(value.name);
      const args = list(value.arguments);
      const cast = isNode(args[1]) && isNode(args[1].value) && args[1].value;
      for (const [i, arg] of args.entries()) {
        let use = byName.test(fn);
        if (/^(?:tuple|array)$/i.test(fn)) use = allowed;
        else if (/^cast$/i.test(fn)) use = !!cast && isText(cast.value);
        // ClickHouse 26.8 finds no rows for has(['a'], column) or CASE column
        // WHEN 'a' on some Enum columns, even when they have the name.
        else if (/^has$/i.test(fn)) use = i === 1;
        else if (/^caseWithExpression$/i.test(fn)) use = i === 0;
        visit(arg, use, false);
      }
      for (const [key, child] of Object.entries(value))
        if (key !== "arguments") visit(child, false, false);
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const root =
        outer &&
        (value.type === "SelectWithUnionQuery" ||
          (value.type === "ExpressionList" && !allowed));
      if (value.type === "SelectQuery" && key === "select")
        // A subquery would pass the value on as an ordinary column.
        for (const column of list(child)) visit(column, outer, false);
      else if (
        value.type === "SelectQuery" &&
        (key === "with" || key === "group_by")
      )
        for (const item of list(child)) visit(item, true, false);
      else if (value.type === "OrderByElement" && key === "expression")
        visit(child, true, false);
      else visit(child, false, root);
    }
  }
  visit(tree, false, true);
}
