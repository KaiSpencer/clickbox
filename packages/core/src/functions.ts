// Keep this entry point independent of Effect for the Node preload.
type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);

const higherOrder =
  /^(array(All|Avg|BottomK|Compact|Count|CumSum|CumSumNonNegative|Difference|Exists|Fill|Filter|First|FirstIndex|FirstOrNull|Fold|Last|LastIndex|LastOrNull|Map|Max|MaxIndex|Min|MinIndex|PackBit\w+|PartialReverseSort|PartialSort|Product|ReverseFill|ReverseSort|ReverseSplit|Sort|Split|Sum|TopK)|map(All|Apply|Exists|Filter|PartialReverseSort|PartialSort|ReverseSort|Sort))$/i;
// Without a function, the first argument of these is a limit.
const limited = /(Partial(Reverse)?Sort|TopK|BottomK)$/i;

// ClickHouse reads a bare name as a function in two places: APPLY(name), and
// the first of several arguments of these functions, as in arrayMap(name, a).
// The name is empty when it is an Identifier parameter.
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
  if (!Array.isArray(list) || list.length < (limited.test(node.name) ? 3 : 2))
    return undefined;
  const first: unknown = list[0];
  return isNode(first) &&
    first.type === "Identifier" &&
    typeof first.name === "string"
    ? first.name
    : undefined;
}
