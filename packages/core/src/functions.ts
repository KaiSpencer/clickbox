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

/** The functions that can compute a key. None of them drops its column. */
export const keyFunctions =
  "lower upper concat CAST toString toUInt8 toUInt16 toUInt32 toUInt64 toInt8 toInt16 toInt32 toInt64 toDate toDateTime toUUID".split(
    " ",
  );
const computesKey = new RegExp(`^(${keyFunctions.join("|")})$`, "i");

/**
 * Finds the lookups whose key is not visibly a column. ClickHouse runs one with
 * a constant key already to work out the types of a query, so a type can depend
 * on a stored row, as in toDateTime(0, dictGet('d', 'zone', 1)). It also drops
 * columns, as in if(1, 1, id). So this accepts only what it knows, and no name
 * that the statement gives to something else.
 */
export function unclearLookups(tree: unknown) {
  const taken = new Set<string>();
  const collect = (value: unknown, parent?: unknown, parameter = false) => {
    if (!value || typeof value !== "object") return;
    const { type, name, alias } = value as Node;
    // The alias of a table is not a value.
    if (alias && !(isNode(parent) && parent.type === "TableExpression"))
      taken.add(String(alias));
    if (parameter && type === "Identifier") taken.add(String(name));
    if (name === "lambda")
      collect(list((value as Node).arguments)[0], value, true);
    for (const child of Object.values(value)) collect(child, value, parameter);
  };
  collect(tree);
  const isColumn = (value: unknown): boolean => {
    if (!isNode(value)) return false;
    // A name can have several parts, and each can contain a dot.
    if (value.type === "Identifier" && typeof value.name === "string")
      return ![...taken].some((t) => `.${value.name}.`.includes(`.${t}.`));
    // A lambda with a name can replace a function.
    if (value.type !== "Function" || taken.has(String(value.name)))
      return false;
    const values = list(value.arguments);
    return (
      values.some(isColumn) &&
      (value.name === "tuple" ||
        (computesKey.test(String(value.name)) &&
          // NULL makes the result NULL.
          values.every(
            (v) => isColumn(v) || string(literalOf(v)) !== undefined,
          )))
    );
  };
  return (node: Node) => isLookup(node) && !isColumn(lookupValues(node)[0]);
}

/** Whether anything in a tree looks something up. */
export const hasLookup = (value: unknown): boolean =>
  !!value &&
  typeof value === "object" &&
  ((isNode(value) && isLookup(value)) || Object.values(value).some(hasLookup));

/**
 * Whether a column of a query is only a lookup of plain values, so that its type
 * is always the type of the attribute. A Nullable key makes that Nullable too, so
 * no value can be a name for which `varies` holds.
 */
export const plainLookup = (node: Node, varies: (value: unknown) => boolean) =>
  isLookup(node) &&
  lookupValues(node).every(
    (value) =>
      isNode(value) &&
      !varies(value) &&
      /^(Literal|Identifier|QueryParameter)$/.test(String(value.type)),
  ) &&
  // Without an alias, the name of the column contains the values.
  (!!node.alias ||
    !lookupValues(node).some((v) => isNode(v) && v.type === "QueryParameter"));

/** Every lookup in a dictionary, or why Clickbox refuses it. */
export function lookups(value: unknown): ReturnType<typeof dictionaryUse>[] {
  if (!value || typeof value !== "object") return [];
  return [
    ...(isNode(value) && isLookup(value) ? [dictionaryUse(value)] : []),
    ...Object.values(value).flatMap(lookups),
  ];
}
