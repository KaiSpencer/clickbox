// Notes come from planning with a few sample values. That proves nothing when
// some other value could switch part of a filter off, as `{kind} = 'all' OR
// name = {name}` does. These checks accept only statements where it cannot.

interface Node {
  type?: unknown;
  name?: unknown;
  alias?: unknown;
  arguments?: { children?: unknown[] };
}
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null;

const comparisons = new Set([
  "equals",
  "notEquals",
  "less",
  "lessOrEquals",
  "greater",
  "greaterOrEquals",
  "in",
  "notIn",
  "has",
  "hasAll",
  "hasAny",
  "position",
  "positionCaseInsensitive",
  "positionCaseInsensitiveUTF8",
  "positionUTF8",
]);
// The start of the pattern decides whether these can use a key.
const patterns = new Set([
  "like",
  "notLike",
  "ilike",
  "notILike",
  "startsWith",
]);
const membership = /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/i;
const limits = new Set(["limit_length", "limit_offset", "limit_by_length"]);

// Every value of these behaves like one of the samples.
const plainPattern = (value: unknown): boolean =>
  isNode(value) &&
  (value.type === "QueryParameter" ||
    value.type === "Literal" ||
    (value.type === "Function" &&
      value.name === "concat" &&
      (value.arguments?.children ?? []).every(plainPattern)));

// The column in `coalesce({name}, name)`, where only null behaves differently.
function fallback(value: unknown) {
  if (!isNode(value) || !/^(?:coalesce|ifNull)$/i.test(String(value.name)))
    return;
  const [first, second, ...rest] = value.arguments?.children ?? [];
  if (
    !rest.length &&
    isNode(first) &&
    first.type === "QueryParameter" &&
    isNode(second) &&
    second.type === "Identifier"
  )
    return second;
}

interface Uses {
  parameter: boolean;
  column: boolean;
}

export function settled(tree: unknown): boolean {
  // Names for expressions without columns, and lambda arguments. Comparing
  // one of these with a parameter gives the same answer for every row.
  const constants = new Set<string>();
  let valid = true;

  function visit(value: unknown, parent?: unknown): Uses {
    const uses = { parameter: false, column: false };
    if (!isNode(value)) return uses;
    if (value.type === "QueryParameter") uses.parameter = true;
    else if (value.type === "Identifier")
      uses.column = !constants.has(String(value.name).split(".").at(-1)!);
    else if (value.type === "Function") {
      let args = value.arguments?.children ?? [];
      if (
        comparisons.has(String(value.name)) &&
        args.some((arg) => !fallback(arg) && visit(arg, value).column)
      )
        args = args.map((arg) => fallback(arg) ?? arg);
      if (value.name === "lambda") bind(args[0]);
      // Without arguments, count() still depends on the rows.
      if (value.name === "count") uses.column = true;
      // The rows of another table decide what this matches.
      if (membership.test(String(value.name)) && isNode(args[1]))
        valid &&=
          args[1].type !== "Identifier" && args[1].type !== "TableIdentifier";
      const { arguments: _, ...others } = value;
      combine(uses, Object.values(others), value, () => false);
      combine(uses, args, value, (arg) => accepts(value, arg));
    } else {
      // Planning runs a scalar or IN subquery, here against placeholder rows.
      if (
        value.type === "Subquery" &&
        !(
          isNode(parent) &&
          (parent.type === "WithElement" || parent.type === "TableExpression")
        )
      )
        valid = false;
      const children = Object.entries(value).filter(
        ([key]) => !limits.has(key),
      );
      combine(
        uses,
        children.map(([, child]) => child),
        value,
        () => false,
      );
    }
    if (
      typeof value.alias === "string" &&
      value.alias &&
      !uses.column &&
      value.type !== "TableIdentifier"
    )
      constants.add(value.alias);
    return uses;
  }
  function bind(names: unknown) {
    if (!isNode(names)) return;
    if (names.type === "Identifier") constants.add(String(names.name));
    names.arguments?.children?.forEach(bind);
  }
  // Adds up what the children use. A part that depends only on parameters has
  // one value for all rows, so it must sit where any value is alike.
  function combine(
    uses: Uses,
    children: readonly unknown[],
    parent: Node,
    accepted: (child: unknown) => boolean,
  ) {
    const found = children.map(
      (child) => [child, visit(child, parent)] as const,
    );
    const column = uses.column || found.some(([, use]) => use.column);
    for (const [child, use] of found)
      if (use.parameter && !use.column && column && !accepted(child))
        valid = false;
    uses.parameter ||= found.some(([, use]) => use.parameter);
    uses.column = column;
  }
  const accepts = ({ name }: Node, child: unknown) =>
    comparisons.has(String(name)) ||
    (patterns.has(String(name)) && plainPattern(child));

  // An alias may be used before it is defined, or build on another.
  let known: number;
  let root: Uses;
  do {
    known = constants.size;
    valid = true;
    root = visit(tree);
  } while (constants.size > known);
  return valid && root.column;
}
