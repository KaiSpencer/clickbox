// Keep this entry point independent of Effect for the Node preload.
type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);

const higherOrder =
  /^(array(All|Avg|BottomK|Compact|Count|CumSum|CumSumNonNegative|Difference|Exists|Fill|Filter|First|FirstIndex|FirstOrNull|Fold|Last|LastIndex|LastOrNull|Map|Max|MaxIndex|Min|MinIndex|PackBit\w+|PartialReverseSort|PartialSort|Product|ReverseFill|ReverseSort|ReverseSplit|Sort|Split|Sum|TopK)|map(All|Apply|Exists|Filter|PartialReverseSort|PartialSort|ReverseSort|Sort))$/i;

// ClickHouse reads a bare name as a function in two places: APPLY(name), and
// the first of several arguments of these functions, as in arrayMap(name, a).
// The name is empty when it is an Identifier parameter.
// In arrayPartialSort(name, a) it can also be a column that holds the limit. The
// tree cannot tell, because untuple, * and their aliases add arguments later.
export function namedFunction(node: Node): string | undefined {
  if (typeof node.func_name === "string") return node.func_name;
  if (
    node.type !== "Function" ||
    typeof node.name !== "string" ||
    !higherOrder.test(node.name) ||
    !isNode(node.arguments)
  )
    return undefined;
  const list = node.arguments.children;
  if (!Array.isArray(list) || list.length < 2) return undefined;
  const first: unknown = list[0];
  return isNode(first) &&
    first.type === "Identifier" &&
    typeof first.name === "string"
    ? first.name
    : undefined;
}

/** A function that looks something up in a dictionary, with what it names. */
export type DictionaryUse = {
  readonly dictionary: string;
  readonly attributes: readonly string[];
};
const lookup =
  /^dict(Has|Get|GetOrNull|GetOrDefault|Get(String|U?Int(8|16|32|64)|Float(32|64)|Date|DateTime|UUID|IPv[46])(OrDefault)?)$/;
export const isLookup = (node: Node) =>
  node.type === "Function" &&
  typeof node.name === "string" &&
  lookup.test(node.name);
const list = (value: unknown): readonly unknown[] =>
  isNode(value) && Array.isArray(value.children) ? value.children : [];
const string = (value: unknown) =>
  isNode(value) &&
  value.field_type === "String" &&
  typeof value.value === "string"
    ? value.value
    : undefined;
const literalOf = (value: unknown) =>
  isNode(value) && value.type === "Literal" ? value.value : undefined;

/** The dictionary and the attributes of a lookup, or why they are not known. */
export function dictionaryUse(node: Node): DictionaryUse | string {
  const fn = String(node.name);
  const [first, second] = list(node.arguments);
  const dictionary = string(literalOf(first));
  if (dictionary === undefined)
    return `${fn} needs the name of a dictionary in single quotes, such as ${fn}('countries', …).`;
  if (!/^[a-z_]\w*$/i.test(dictionary))
    return `${fn} needs the plain name of a dictionary in this database, without the name of the database.`;
  if (fn === "dictHas") return { dictionary, attributes: [] };
  // ('a', 'b') is one literal, and tuple('a', 'b') is a function.
  const value = literalOf(second);
  const names =
    isNode(value) && value.field_type === "Tuple" && Array.isArray(value.value)
      ? value.value.map(string)
      : isNode(second) && second.type === "Function" && second.name === "tuple"
        ? list(second.arguments).map((item) => string(literalOf(item)))
        : [string(value)];
  const attributes = names.filter((name) => name !== undefined);
  return attributes.length && attributes.length === names.length
    ? { dictionary, attributes }
    : `${fn} needs the name of an attribute in single quotes, or several in parentheses, such as ('a', 'b').`;
}

// Everything after the names: the key, and a default.
const lookupValues = (node: Node) =>
  list(node.arguments).slice(node.name === "dictHas" ? 1 : 2);

/**
 * Finds the lookups whose key no column decides. ClickHouse runs these already
 * to work out the types of a query, so a type can depend on a stored row, as in
 * toDateTime(0, dictGet('d', 'zone', 1)). This follows aliases and the
 * parameters of a lambda, and takes any subquery for one value.
 */
export function constantLookups(tree: unknown) {
  const constants = new Set<string>();
  const named: [string, unknown][] = [];
  const hasColumn = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some(hasColumn);
    const node = value as Node;
    if (node.type === "Subquery" || node.type === "Literal") return false;
    if (node.type === "Identifier")
      // The first part of k.a can be a constant tuple.
      return ![node.name, String(node.name).split(".")[0]].some((name) =>
        constants.has(String(name)),
      );
    return (
      /Asterisk|Columns/.test(String(node.type)) ||
      Object.values(node).some(hasColumn)
    );
  };
  const collect = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const node = value as Node;
    if (typeof node.alias === "string" && node.type !== "TableIdentifier")
      named.push([node.alias, { ...node, alias: undefined }]);
    const [first, ...values] = list(node.arguments);
    const parameters = (lambda: Node) =>
      list(
        (list(lambda.arguments)[0] as Node | undefined)?.arguments,
      ) as Node[];
    if (isNode(first) && first.name === "lambda")
      for (const { name } of parameters(first))
        named.push([String(name), values]);
    // A lambda with a name can be called with anything.
    if (node.name === "lambda" && node.alias)
      for (const { name } of parameters(node)) constants.add(String(name));
    Object.values(node).forEach(collect);
  };
  collect(tree);
  let size;
  do {
    size = constants.size;
    for (const [name, value] of named)
      if (!hasColumn(value)) constants.add(name);
  } while (constants.size > size);
  return (node: Node) => isLookup(node) && !hasColumn(lookupValues(node));
}

/** Whether anything in a tree looks something up. */
export const hasLookup = (value: unknown): boolean =>
  !!value &&
  typeof value === "object" &&
  ((isNode(value) && isLookup(value)) || Object.values(value).some(hasLookup));

/**
 * Whether a column of a query is only a lookup of plain values, so that its type
 * is always the type of the attribute.
 */
export const plainLookup = (node: Node) =>
  isLookup(node) &&
  lookupValues(node).every(
    (value) =>
      isNode(value) &&
      /^(Literal|Identifier|QueryParameter)$/.test(String(value.type)),
  ) &&
  // Without an alias, the name of the column contains the values.
  (!!node.alias ||
    !lookupValues(node).some((v) => isNode(v) && v.type === "QueryParameter"));
