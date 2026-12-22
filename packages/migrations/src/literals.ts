import type { EditorToken } from "@clickbox/core/lexer";

// ClickHouse stores another number, without an error, when a literal does not
// fit an integer column. Read the literal from the statement: the parser's tree
// rounds large numbers and reports some of them wrongly. ClickHouse has many
// ways to write a value, so accept only what is read exactly here.
type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node =>
  !!value && typeof value === "object" && !Array.isArray(value);
const node = (value: unknown): Node => (isNode(value) ? value : {});
const text = (value: unknown) => (typeof value === "string" ? value : "");
const children = (value: unknown): readonly Node[] => {
  const list = node(value).children;
  return Array.isArray(list) ? list.filter(isNode) : [];
};

type Literal =
  // Without a value, the number is not an integer or cannot be read.
  | { readonly kind: "number"; readonly value?: bigint | undefined }
  | { readonly kind: "text"; readonly value: string }
  | {
      readonly kind: "array" | "tuple" | "map";
      readonly items: readonly Literal[];
    }
  // An item of an array, tuple or map can also be an expression, such as a
  // column. Unreadable means a value that is written in an unusual way.
  | { readonly kind: "null" | "boolean" | "expression" | "unreadable" };

// ClickHouse reads a larger number as a float, and can add to it when it turns
// that into a wide integer: Int128 DEFAULT 1e21 stores 1000000000000000000010.
const limit = 1n << 64n;
function numeric(written: string): bigint | undefined {
  const digits = written.replaceAll("_", "").toLowerCase();
  const whole = /^(\d+|0x[\da-f]+|0b[01]+)$/.test(digits);
  if (whole) {
    const value = BigInt(digits.replace(/^0+(?=\d)/, ""));
    return value < limit ? value : undefined;
  }
  // Any other number is a float. Compare what was written with what it holds.
  const [, units, fraction = "", exponent = "0"] =
    /^(\d+)\.?(\d*)(?:e([+-]?\d{1,3}))?$/.exec(digits) ?? [];
  if (units === undefined) return undefined;
  const shift = Number(exponent) - fraction.length;
  const amount = BigInt(units + fraction);
  const scale = 10n ** BigInt(Math.abs(shift));
  if (shift < 0 && amount % scale) return undefined;
  const value = shift < 0 ? amount / scale : amount * scale;
  const held = Number(digits);
  return value < limit && BigInt(held) === value ? value : undefined;
}

// Reads a whole expression, or nothing if it is not a literal.
export function readLiteral(
  tokens: readonly EditorToken[],
): Literal | undefined {
  let at = 0;
  const take = (symbol: string) => tokens[at]?.text === symbol && !!++at;
  const items = (end: string) => {
    const list: Literal[] = [];
    let commas = 0;
    while (!take(end)) {
      const item = read();
      if (!item) return undefined;
      list.push(item);
      if (take(",")) commas++;
      else if (tokens[at]?.text !== end) return undefined;
    }
    return { list, commas };
  };
  function read(): Literal | undefined {
    if (take("+")) return signed(1n);
    if (take("-")) return signed(-1n);
    if (take("[")) {
      const found = items("]");
      return found && { kind: "array", items: found.list };
    }
    if (take("(")) {
      const found = items(")");
      const [only] = found?.list ?? [];
      return found && only && !found.commas
        ? only
        : found && { kind: "tuple", items: found.list };
    }
    const token = tokens[at];
    if (!token) return undefined;
    at++;
    if (token.number) return { kind: "number", value: numeric(token.text) };
    const quoted = /^'([^]*)'$|^\$(\w*)\$([^]*)\$\2\$$/.exec(token.text);
    if (quoted) return { kind: "text", value: quoted[1] ?? quoted[3] ?? "" };
    if (!token.word) return undefined;
    const word = token.text.toLowerCase();
    if (word === "null") return { kind: "null" };
    if (word === "true" || word === "false") return { kind: "boolean" };
    if (word !== "array" && word !== "tuple" && word !== "map")
      return undefined;
    if (!take("(")) return undefined;
    const found = items(")");
    return found && { kind: word, items: found.list };
  }
  function signed(sign: bigint): Literal | undefined {
    const item = read();
    if (item?.kind !== "number") return undefined;
    const { value } = item;
    // ClickHouse can wrap a number that is negated twice.
    if (value !== undefined && value < 0n) return undefined;
    // ClickHouse negates in 64 bits, or as a float.
    if (value === undefined || (sign < 0n && value > 1n << 63n))
      return { kind: "number" };
    return { kind: "number", value: value * sign };
  }
  const literal = read();
  return at === tokens.length ? literal : undefined;
}

// Reads an array, tuple or map in which some items are expressions, such as
// (256, id). The parser's tree does not depend on how names and values are
// written, but it rounds, so only whole numbers that it holds exactly count.
function readTree(value: unknown, named: ReadonlySet<string>): Literal {
  const { type, name, arguments: list, value: held } = node(value);
  if (type === "Literal") return readHeld(held);
  if (type === "Function") {
    const word = text(name).toLowerCase();
    if (word === "array" || word === "tuple" || word === "map")
      return {
        kind: word,
        items: children(list).map((item) => readTree(item, named)),
      };
    if (word === "negate" && constant(value)) return { kind: "unreadable" };
  }
  // The second item of (256 AS a, a) is 256 too.
  return {
    kind:
      type === "Identifier" && named.has(text(name))
        ? "unreadable"
        : "expression",
  };
}
function readHeld(held: unknown): Literal {
  const { field_type, value } = node(held);
  const type = text(field_type);
  if (Array.isArray(value) && /^(Array|Tuple|Map)$/.test(type))
    return {
      kind: type.toLowerCase() as "array" | "tuple" | "map",
      items: value.map(readHeld),
    };
  if (type === "Null") return { kind: "null" };
  if (type === "Bool") return { kind: "boolean" };
  if (type === "String" && typeof value === "string")
    return { kind: "text", value };
  const number = Number(value);
  return /^U?Int64$/.test(type) && Number.isSafeInteger(number)
    ? { kind: "number", value: BigInt(number) }
    : { kind: "unreadable" };
}
function aliasNames(value: unknown): readonly string[] {
  if (!value || typeof value !== "object") return [];
  const own = text(node(value).alias);
  return [...(own ? [own] : []), ...Object.values(value).flatMap(aliasNames)];
}

// The other names of the integer types, from system.data_type_families.
const aliases = new Map(
  Object.entries({
    Int8: "TINYINT|INT1|BYTE",
    Int16: "SMALLINT",
    Int32: "INT|INTEGER|MEDIUMINT",
    Int64: "BIGINT|SIGNED",
  }).flatMap(([type, names]) =>
    names
      .split("|")
      .flatMap((name) => [
        [name, type] as const,
        [name + " SIGNED", type] as const,
        [name + " UNSIGNED", "U" + type] as const,
      ]),
  ),
);
for (const name of ["UNSIGNED", "BIT", "SET"]) aliases.set(name, "UInt64");
aliases.set("YEAR", "UInt16");
const integerType = (type: Node) => {
  const name = text(type.name);
  const canonical = aliases.get(name.toUpperCase()) ?? name;
  return /^U?Int(8|16|32|64|128|256)$/.test(canonical) ? canonical : undefined;
};
// The types inside another type. A named tuple wraps each in a pair.
const inside = (type: Node) =>
  children(type.arguments).map((item) =>
    item.type === "NameTypePair" ? node(item.data_type) : item,
  );
function firstInteger(type: Node): string | undefined {
  const own = integerType(type);
  if (own) return own;
  for (const item of inside(type)) {
    const found = firstInteger(item);
    if (found) return found;
  }
  return undefined;
}

export type Misfit = {
  readonly type: string;
  // False if the literal could not be read exactly.
  readonly certain: boolean;
};
function misfit(
  type: Node,
  literal: Literal,
  nested = false,
): Misfit | undefined {
  const name = text(type.name).toLowerCase();
  const inner = inside(type);
  const last = inner.at(-1);
  if (/^(nullable|lowcardinality|simpleaggregatefunction)$/.test(name) && last)
    return misfit(last, literal, nested);
  if (literal.kind === "null" || literal.kind === "expression")
    return undefined;
  const integer = integerType(type);
  if (integer) {
    // Beside a boolean, ClickHouse reads the numbers in an array as booleans.
    if (literal.kind === "boolean")
      return nested ? { type: integer, certain: false } : undefined;
    let value: bigint | undefined;
    if (literal.kind === "number") value = literal.value;
    else if (literal.kind === "text" && /^[+-]?\d+$/.test(literal.value)) {
      // '-0' becomes NULL in a nullable unsigned column.
      if (literal.value.startsWith("-") && integer.startsWith("U"))
        return { type: integer, certain: true };
      value = BigInt(literal.value.replace("+", ""));
    } else return { type: integer, certain: false };
    const width = Number(/\d+$/.exec(integer)![0]);
    const kept =
      value !== undefined &&
      (integer.startsWith("U")
        ? BigInt.asUintN(width, value)
        : BigInt.asIntN(width, value));
    if (kept === value) return undefined;
    // A wide integer may have room for a number that cannot be read here.
    return { type: integer, certain: value !== undefined || width <= 64 };
  }
  const found = firstInteger(type);
  // ClickHouse picks a type of Variant that holds the value, or refuses it.
  if (!found || name === "variant") return undefined;
  if (literal.kind === "text" && /^(\[\]|\{\})$/.test(literal.value))
    return undefined;
  const parts = pairs(name, inner, literal);
  if (!parts) return { type: found, certain: false };
  for (const [target, item] of parts) {
    const lost = misfit(target, item, true);
    if (lost) return lost;
  }
  return undefined;
}
// Each value in a literal with its type, or nothing if the shapes differ.
function pairs(
  name: string,
  inner: readonly Node[],
  literal: Literal,
): readonly (readonly [Node, Literal])[] | undefined {
  if (!("items" in literal)) return undefined;
  const { items } = literal;
  const zip = (values: readonly Literal[]) =>
    values.length === inner.length
      ? inner.map((type, i) => [type, values[i]!] as const)
      : undefined;
  if (name === "array" && literal.kind === "array" && inner[0])
    return items.map((item) => [inner[0]!, item]);
  if (name === "tuple" && literal.kind === "tuple") return zip(items);
  if (name === "map" && literal.kind === "map" && items.length % 2 === 0)
    return items.map((item, i) => [inner[i % 2]!, item]);
  // A map can also be written as an array of pairs. The other form, a tuple of
  // all keys and all values, is not read here.
  if (name !== "map" || literal.kind !== "array") return undefined;
  const all = items.map((item) =>
    item.kind === "expression"
      ? inner.map((type) => [type, item] as const)
      : item.kind === "tuple"
        ? zip(item.items)
        : undefined,
  );
  return all.every((item) => item !== undefined) ? all.flat() : undefined;
}

// In [(flag, 1.5), (7, 2)] ClickHouse can read 7 as a boolean, because the first
// tuple has one in that position. The type of an expression is not known here,
// so report every number but 0 and 1 that shares a position with one. A plain
// array such as [flag, 7] keeps its numbers.
function besideExpression(
  type: Node,
  literals: readonly Literal[],
  depth: "single" | "item" | "nested" = "single",
): Misfit | undefined {
  const name = text(type.name).toLowerCase();
  const inner = inside(type);
  const last = inner.at(-1);
  if (/^(nullable|lowcardinality|simpleaggregatefunction)$/.test(name) && last)
    return besideExpression(last, literals, depth);
  const integer = integerType(type);
  if (integer)
    return depth === "nested" &&
      literals.some((item) => item.kind === "expression") &&
      literals.some(
        (item) =>
          item.kind === "number" && item.value !== 0n && item.value !== 1n,
      )
      ? { type: integer, certain: false }
      : undefined;
  const positions = new Map<Node, Literal[]>();
  for (const literal of literals)
    for (const [target, item] of literal.kind === "expression"
      ? inner.map((target) => [target, literal] as const)
      : (pairs(name, inner, literal) ?? []))
      positions.set(target, [...(positions.get(target) ?? []), item]);
  // A map can be written as an array of pairs.
  const pairwise = name === "map" && literals.some((l) => l.kind === "array");
  const next =
    depth !== "single" || pairwise
      ? "nested"
      : name === "array" || name === "map"
        ? "item"
        : "single";
  for (const [target, items] of positions) {
    const lost = besideExpression(target, items, next);
    if (lost) return lost;
  }
  return undefined;
}

// Whether an expression only writes down a value.
function constant(value: unknown): boolean {
  const { type, name, arguments: list } = node(value);
  return (
    type === "Literal" ||
    (type === "Function" &&
      /^(array|tuple|map|negate)$/i.test(text(name)) &&
      children(list).every(constant))
  );
}

// What a column's DEFAULT would lose, if it is a literal.
export function defaultMisfit(
  column: unknown,
  tokens: readonly EditorToken[] | undefined,
): Misfit | undefined {
  const { data_type, default_expression } = node(column);
  if (!default_expression || !data_type) return undefined;
  const type = node(data_type);
  const found = firstInteger(type);
  if (!found) return undefined;
  const exact = tokens && readLiteral(tokens);
  if (exact) return misfit(type, exact);
  if (!tokens || constant(default_expression))
    return { type: found, certain: false };
  const literal = readTree(
    default_expression,
    new Set(aliasNames(default_expression)),
  );
  return misfit(type, literal) ?? besideExpression(type, [literal]);
}
