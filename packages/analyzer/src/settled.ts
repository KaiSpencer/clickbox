// Notes come from planning with a few sample values. That proves nothing when
// some other value could switch part of a filter off, as `{kind} = 'all' OR
// name = {name}` does. These checks accept only statements where it cannot.

interface Node {
  type?: unknown;
  name?: unknown;
  alias?: unknown;
  arguments?: { children?: unknown[] };
  with?: { children?: unknown[] };
  list_of_selects?: { children?: unknown[] };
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
// A value can cancel one branch of these, which leaves another to use a key:
// `id = 1 OR (name = {name} AND name != 'x')`.
const branches = /^(?:or|xor|not|if|multiIf|caseWithExpression)$/i;
const membership = /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/i;
const limits = new Set(["limit_length", "limit_offset", "limit_by_length"]);

// These keep a value distinct. Others, such as `domain({url})`, can turn every
// sample into an empty value, which no index uses.
const conversions =
  /^(?:_?CAST|array|concat|fromUnixTimestamp(?:64\w+)?|lower|minus|multiply|now(?:64)?|plus|to(?:Date(?:32|Time|Time64)?|(?:U?Int|Float|Decimal)\d+|Interval\w+|LowCardinality|Nullable|StartOf\w+|String|TimeZone|UUID)|today|tuple|upper|yesterday)$/i;
const plainValue = (value: unknown): boolean =>
  isNode(value) &&
  (value.type === "QueryParameter" ||
    value.type === "Literal" ||
    (value.type === "Function" &&
      conversions.test(String(value.name)) &&
      (value.arguments?.children ?? []).every(plainValue)));

const condition = (value: unknown) =>
  isNode(value) &&
  value.type === "Function" &&
  /^(?:and|or|xor|not|if|multiIf|caseWithExpression|(?:not)?equals|(?:less|greater)(?:OrEquals)?|(?:not)?i?like|startsWith|(?:global)?(?:not)?in)$/i.test(
    String(value.name),
  );

// Every value of these behaves like one of the samples.
const plainPattern = (value: unknown): boolean =>
  isNode(value) &&
  (value.type === "QueryParameter" ||
    value.type === "Literal" ||
    (value.type === "Function" &&
      value.name === "concat" &&
      (value.arguments?.children ?? []).every(plainPattern)));

// The column in `coalesce({name}, name)`. Compared with another column, no
// value lets it use a key.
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
  // Names for expressions with a parameter. Used outside AND, one could hide
  // a branch.
  const parameterized = new Set<string>();
  let valid = true;
  const queries = new Set<string>();
  const sources = new Map<string, number>();

  function visit(value: unknown, parent?: unknown): Uses {
    const uses = { parameter: false, column: false };
    if (!isNode(value)) return uses;
    if (value.type === "QueryParameter") uses.parameter = true;
    else if (value.type === "Identifier") {
      const name = String(value.name).split(".").at(-1)!;
      uses.column = !constants.has(name);
      uses.parameter = parameterized.has(name);
      if (uses.parameter && within(parent)) valid = false;
    } else if (value.type === "Function") {
      const args = value.arguments?.children ?? [];
      const name = String(value.name);
      if (value.name === "lambda") bind(args[0]);
      // Without arguments, count() still depends on the rows.
      if (value.name === "count") uses.column = true;
      // The rows of another table decide what this matches.
      if (membership.test(name) && isNode(args[1]))
        valid &&=
          args[1].type !== "Identifier" && args[1].type !== "TableIdentifier";
      const { arguments: _, ...others } = value;
      combine(uses, Object.values(others), value);
      let compared = false,
        replaced = false;
      const found = args.map((arg) => {
        const column = comparisons.has(name) ? fallback(arg) : undefined;
        const use = visit(column ?? arg, value);
        if (column) replaced = use.parameter = true;
        else compared ||= use.column;
        return [arg, use] as const;
      });
      if (replaced && !compared) valid = false;
      add(uses, found, (arg) => accepts(value, arg));
      // `(id = 7) = ({mode} = 'include')` is a condition in disguise.
      if (uses.parameter && comparisons.has(name) && args.some(condition))
        valid = false;
      if (
        uses.parameter &&
        (branches.test(name) || (name === "and" && within(parent)))
      )
        valid = false;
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
      const name = String(value.name);
      // The editor cannot resolve columns in these.
      if (
        value.type === "SelectIntersectExceptQuery" ||
        (value.list_of_selects?.children?.length ?? 1) > 1
      )
        valid = false;
      if (value.type === "TableIdentifier") sources.set(name, reads(name) + 1);
      const before = new Map(sources);
      if (value.type === "WithElement") {
        // Two CTEs with one name cannot be told apart.
        if (queries.has(name)) valid = false;
        queries.add(name);
      }
      const children = Object.entries(value).filter(
        ([key]) => !limits.has(key),
      );
      combine(
        uses,
        children.map(([, child]) => child),
        value,
      );
      // A CTE that reads a table of the same name does not read itself.
      if (value.type === "WithElement")
        sources.set(name, before.get(name) ?? 0);
      // ClickHouse drops a CTE that nothing reads, so its filter has no plan.
      for (const child of value.with?.children ?? [])
        if (isNode(child) && child.type === "WithElement") {
          const name = String(child.name);
          if (reads(name) === (before.get(name) ?? 0)) valid = false;
        }
    }
    if (
      typeof value.alias === "string" &&
      value.alias &&
      value.type !== "TableIdentifier"
    ) {
      if (!uses.column) constants.add(value.alias);
      if (uses.parameter) parameterized.add(value.alias);
    }
    return uses;
  }
  const within = (parent: unknown) =>
    isNode(parent) && parent.type === "Function" && parent.name !== "and";
  const reads = (name: string) => sources.get(name) ?? 0;
  function bind(names: unknown) {
    if (!isNode(names)) return;
    if (names.type === "Identifier") constants.add(String(names.name));
    names.arguments?.children?.forEach(bind);
  }
  function combine(uses: Uses, children: readonly unknown[], parent: Node) {
    const found = children.map(
      (child) => [child, visit(child, parent)] as const,
    );
    add(uses, found, () => false);
  }
  // Adds up what the children use. A part that depends only on parameters has
  // one value for all rows, so it must sit where any value is alike.
  function add(
    uses: Uses,
    found: readonly (readonly [unknown, Uses])[],
    accepted: (child: unknown) => boolean,
  ) {
    const column = uses.column || found.some(([, use]) => use.column);
    for (const [child, use] of found)
      if (use.parameter && !use.column && column && !accepted(child))
        valid = false;
    uses.parameter ||= found.some(([, use]) => use.parameter);
    uses.column = column;
  }
  const accepts = ({ name }: Node, child: unknown) =>
    (comparisons.has(String(name)) && plainValue(child)) ||
    (patterns.has(String(name)) && plainPattern(child));

  // An alias may be used before it is defined, or build on another.
  let known: number;
  let root: Uses;
  do {
    known = constants.size + parameterized.size;
    valid = true;
    queries.clear();
    sources.clear();
    root = visit(tree);
  } while (constants.size + parameterized.size > known);
  return valid && root.column;
}
