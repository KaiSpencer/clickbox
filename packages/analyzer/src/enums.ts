import { definition, hasEnum, type Definition } from "clickbox/sql";
import { literalNames } from "./choices.ts";

type Node = Record<string, unknown>;
interface Parameter {
  name: string;
  array: boolean;
  names: string[];
  // The name could also be that of a column.
  column?: boolean;
}
// The Enum parameter that each alias stands for.
type Scope = ReadonlyMap<string, Parameter>;

const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] =>
  isNode(value) && Array.isArray(value.children) ? value.children : [];
const enumNames = (type: Definition): string[] =>
  type.kind === "Enum" ? type.names : enumNames(type.children[0]!);
const isText = (type: unknown) =>
  typeof type === "string" &&
  type.replace(/\b(?:Array|LowCardinality|Nullable)\(|[)\s]/g, "") === "String";

function enumParameter(node: unknown, scope: Scope): Parameter | undefined {
  if (!isNode(node)) return;
  if (node.type === "QueryParameter") {
    const type = definition(String(node.param_type));
    return hasEnum(type)
      ? {
          name: String(node.name),
          array: type.kind === "Array",
          names: enumNames(type),
        }
      : undefined;
  }
  if (node.type !== "Identifier") return;
  // An Identifier parameter could name any alias.
  if (list(node).length) {
    const parameter = scope.values().next().value;
    return parameter && { ...parameter, column: true };
  }
  return scope.get(String(node.name));
}

// 'a', NULL, ('a', 'b'), ['a', 'b'] or a parameter that holds text.
function areNames(value: unknown): boolean {
  if (!isNode(value)) return false;
  if (value.type === "QueryParameter") return isText(value.param_type);
  if (value.type === "Literal") return areNames(value.value);
  return Array.isArray(value.value)
    ? value.value.every(areNames)
    : value.field_type === "String" || value.field_type === "Null";
}

const isLambda = (node: Node) =>
  node.type === "Function" && node.name === "lambda";

// The functions that the rules below, and the CAST that Clickbox adds, rely on.
const trusted =
  /^(?:array|cast|casewithexpression|equals|notequals|is(?:not)?distinctfrom|is(?:not)?null|(?:not)?empty|length|tostring|(?:global)?(?:not)?in|has(?:any|all)?|tuple)$/i;

// WITH (a, b) -> a < b AS equals changes what = does.
function checkLambdaNames(tree: unknown) {
  const aliased: [string, Node][] = [];
  function collect(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (isNode(value) && typeof value.alias === "string")
      aliased.push([value.alias, value]);
    Object.values(value).forEach(collect);
  }
  collect(tree);
  const lambdas = new Set<string>();
  let size;
  do {
    size = lambdas.size;
    for (const [alias, node] of aliased)
      if (
        isLambda(node) ||
        (node.type === "Identifier" && lambdas.has(String(node.name)))
      )
        lambdas.add(alias);
  } while (lambdas.size > size);
  for (const name of lambdas)
    if (trusted.test(name))
      throw Error(
        `Rename the lambda ${name}. It replaces a function that Enum parameters need`,
      );
}

function selectScope(select: Node, parent: Scope): Scope {
  const aliased: [string, Node, boolean][] = [];
  const hidden = new Set<string>();
  function collect(value: unknown, lambda: boolean) {
    if (!value || typeof value !== "object") return;
    if (isNode(value)) {
      // The alias of a table does not hide the alias of a value.
      if (value.type === "SelectQuery" || value.type === "TableExpression")
        return;
      if (typeof value.alias === "string") {
        aliased.push([value.alias, value, lambda]);
        // An alias inside a lambda only exists there, and an alias for a lambda
        // is a function.
        // The loop below adds the alias of another alias again.
        if (
          !lambda &&
          !(value.type === "Identifier" && value.name === value.alias) &&
          !isLambda(value)
        )
          hidden.add(value.alias);
      }
      lambda ||= isLambda(value);
    }
    for (const child of Object.values(value)) collect(child, lambda);
  }
  for (const child of Object.values(select)) collect(child, false);
  const scope = new Map(
    select.tables
      ? [...parent].map(
          ([alias, p]) => [alias, { ...p, column: true }] as const,
        )
      : parent,
  );
  for (const alias of hidden) scope.delete(alias);
  // An alias can refer to one that is declared after it.
  let size;
  do {
    size = scope.size;
    for (const [alias, node, lambda] of aliased) {
      const parameter = enumParameter(node, scope);
      if (parameter)
        scope.set(alias, lambda ? { ...parameter, column: true } : parameter);
    }
  } while (scope.size > size);
  return scope;
}

// ClickHouse applies the WITH of the first SELECT to the whole UNION.
function unionScope(union: Node, parent: Scope): Scope {
  let first: unknown = union;
  while (isNode(first) && first.type !== "SelectQuery")
    first = list(first.list_of_selects)[0];
  return isNode(first) ? selectScope({ with: first.with }, parent) : parent;
}

// A misspelled name is never equal to the parameter, and ClickHouse can't tell.
function checkNames(parameter: Parameter | undefined, compared: unknown[]) {
  if (!parameter || parameter.column) return;
  const { name, names } = parameter;
  const literals = (value: unknown): string[] =>
    literalNames(value) ??
    (isNode(value) && /^(?:array|tuple)$/i.test(String(value.name))
      ? list(value.arguments).flatMap(literals)
      : []);
  const unknown = compared
    .flatMap(literals)
    .find((literal) => !names.includes(literal));
  if (unknown !== undefined)
    throw Error(
      `Enum parameter ${name} has no name ${JSON.stringify(unknown)}. It has ${names.map((item) => JSON.stringify(item)).join(", ")}`,
    );
}

// Clickbox sends an Enum parameter as text, so that it matches by name. Other
// expressions can tell the two apart: `<` compares numbers for an Enum and
// letters for text. Accept only the forms below, where the other values are
// names or ClickHouse fails on them, and refuse the rest.
export function checkEnums(tree: unknown) {
  checkLambdaNames(tree);
  function visit(value: unknown, scope: Scope, outer: boolean): void {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, scope, outer);
      return;
    }
    if (!isNode(value)) return;
    const parameter = enumParameter(value, scope);
    if (parameter)
      throw Error(
        `Enum parameter ${parameter.name} is used where its text could give another result. Use =, !=, column IN {…} or has(column, {…}) with names, or convert it first with toString() or CAST(… AS Array(String))`,
      );
    if (value.type === "SelectQuery") {
      const inner = selectScope(value, scope);
      for (const [key, child] of Object.entries(value)) {
        // A subquery would pass the value on as an ordinary column.
        const plain = key === "with" || (key === "select" && outer);
        for (const item of plain ? list(child) : [child])
          if (!plain || !enumParameter(item, inner)) visit(item, inner, false);
      }
      return;
    }
    if (value.type === "Function") {
      visitFunction(value, scope);
      return;
    }
    if (value.type === "SelectWithUnionQuery") scope = unionScope(value, scope);
    for (const [key, child] of Object.entries(value))
      if (
        // Every row has the same value, so it does not affect the order.
        value.type !== "OrderByElement" ||
        key !== "expression" ||
        !enumParameter(child, scope)
      )
        visit(child, scope, outer);
  }

  function visitFunction(node: Node, scope: Scope) {
    for (const [key, child] of Object.entries(node))
      if (key !== "arguments") visit(child, scope, false);
    const fn = String(node.name).toLowerCase();
    const args = list(node.arguments);
    const isEnum = (arg: unknown) => !!enumParameter(arg, scope);
    // A list of names and parameters. Other values could change its type.
    const isList = (arg: unknown) =>
      isNode(arg) &&
      arg.type === "Function" &&
      arg.alias === undefined &&
      /^(?:array|tuple)$/i.test(String(arg.name)) &&
      list(arg.arguments).every((item) => areNames(item) || isEnum(item));
    let accepts: (arg: unknown, i: number) => boolean = () => false;
    if (fn === "lambda") {
      const inner = new Map(scope);
      for (const arg of list(isNode(args[0]) && args[0].arguments))
        if (isNode(arg)) inner.delete(String(arg.name));
      visit(args[1], inner, false);
      return;
    }
    if (
      /^(?:equals|notequals|is(?:not)?distinctfrom|is(?:not)?null|tostring)$/.test(
        fn,
      )
    )
      accepts = isEnum;
    // ClickHouse has these for text, but not for an Enum.
    else if (/^(?:(?:not)?empty|length)$/.test(fn))
      accepts = (arg) => !!enumParameter(arg, scope)?.array;
    else if (/^(?:global)?(?:not)?in$/.test(fn))
      accepts = (arg, i) =>
        i === 1
          ? isEnum(arg) || isList(arg)
          : isEnum(arg) &&
            (areNames(args[1]) || isEnum(args[1]) || isList(args[1]));
    else if (fn === "hasany" || fn === "hasall")
      accepts = (arg) => isEnum(arg) || isList(arg);
    // ClickHouse 26.8 finds no rows for has(['a'], column) or CASE column WHEN
    // 'a' on some Enum columns, even when they have the name.
    else if (fn === "has")
      accepts = (arg, i) =>
        isEnum(arg) && (i === 1 || areNames(args[1]) || isEnum(args[1]));
    else if (fn === "casewithexpression") {
      const names = args.every(
        (arg, i) => i % 2 === 0 || i === args.length - 1 || areNames(arg),
      );
      accepts = (arg, i) => i === 0 && names && isEnum(arg);
    } else if (fn === "cast") {
      const type = isNode(args[1]) && isNode(args[1].value) && args[1].value;
      accepts = (arg, i) =>
        i === 0 && !!type && isText(type.value) && isEnum(arg);
    }
    if (
      /^(?:has|hasany|hasall|(?:not)?equals|is(?:not)?distinctfrom|(?:global)?(?:not)?in|casewithexpression)$/.test(
        fn,
      )
    )
      for (const [i, arg] of args.entries()) {
        // CASE {p} WHEN 'name' THEN result, with other pairs and an ELSE.
        const compared =
          fn === "casewithexpression"
            ? args.filter((_, j) => j % 2 === 1 && j < args.length - 1)
            : [args[1 - i]];
        if (fn !== "casewithexpression" || i === 0)
          checkNames(enumParameter(arg, scope), compared);
      }
    for (const [i, arg] of args.entries())
      if (!accepts(arg, i)) visit(arg, scope, false);
  }
  visit(tree, new Map(), true);
}
