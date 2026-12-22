import type { EditorToken } from "@clickbox/core/lexer";

// ClickHouse stores another number, without an error, when a literal does not
// fit an integer column. Read the literal from the statement: the parser's tree
// rounds large numbers and reports some of them wrongly.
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
  | { readonly kind: "list" | "map"; readonly items: readonly Literal[] }
  | { readonly kind: "word" };

function numeric(written: string): bigint | undefined {
  const digits = written.replaceAll("_", "").toLowerCase();
  const whole = /^(\d+|0x[\da-f]+|0b[01]+)$/.test(digits);
  if (whole) {
    const value = BigInt(digits.replace(/^0+(?=\d)/, ""));
    // ClickHouse reads a larger number as a float.
    return value < 1n << 64n || BigInt(Number(value)) === value
      ? value
      : undefined;
  }
  const value = Number(digits);
  return Number.isInteger(value) ? BigInt(value) : undefined;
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
      return found && { kind: "list", items: found.list };
    }
    if (take("(")) {
      const found = items(")");
      const [only] = found?.list ?? [];
      return found && only && !found.commas
        ? only
        : found && { kind: "list", items: found.list };
    }
    const token = tokens[at];
    if (!token) return undefined;
    at++;
    if (token.number) return { kind: "number", value: numeric(token.text) };
    const quoted = /^'([^]*)'$|^\$(\w*)\$([^]*)\$\2\$$/.exec(token.text);
    if (quoted) return { kind: "text", value: quoted[1] ?? quoted[3] ?? "" };
    if (!token.word) return undefined;
    const word = token.text.toLowerCase();
    if (/^(null|true|false|inf|nan)$/.test(word)) return { kind: "word" };
    if (!/^(array|tuple|map)$/.test(word) || !take("(")) return undefined;
    const found = items(")");
    return (
      found && { kind: word === "map" ? "map" : "list", items: found.list }
    );
  }
  function signed(sign: bigint): Literal | undefined {
    const item = read();
    if (item?.kind === "word") return item;
    if (item?.kind !== "number") return undefined;
    const { value } = item;
    // ClickHouse negates in 64 bits, or as a float.
    if (value === undefined || (sign < 0n && value > 1n << 63n))
      return { kind: "number" };
    return { kind: "number", value: value * sign };
  }
  const literal = read();
  return at === tokens.length ? literal : undefined;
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
  // False if the literal could not be read.
  readonly certain: boolean;
};
function misfit(type: Node, literal: Literal): Misfit | undefined {
  const name = text(type.name).toLowerCase();
  const inner = inside(type);
  const last = inner.at(-1);
  if (/^(nullable|lowcardinality|simpleaggregatefunction)$/.test(name) && last)
    return misfit(last, literal);
  if (literal.kind === "word") return undefined;
  const integer = integerType(type);
  if (integer) {
    let value: bigint | undefined;
    if (literal.kind === "number") value = literal.value;
    else if (literal.kind === "text") {
      // ClickHouse refuses any other text itself.
      if (!/^[+-]?\d+$/.test(literal.value)) return undefined;
      // '-0' becomes NULL in a nullable unsigned column.
      if (literal.value.startsWith("-") && integer.startsWith("U"))
        return { type: integer, certain: true };
      value = BigInt(literal.value.replace("+", ""));
    } else return undefined;
    const width = Number(/\d+$/.exec(integer)![0]);
    const kept =
      value !== undefined &&
      (integer.startsWith("U")
        ? BigInt.asUintN(width, value)
        : BigInt.asIntN(width, value));
    return kept === value ? undefined : { type: integer, certain: true };
  }
  if (literal.kind === "text") {
    // '[256]' is read as an array. Only an empty one is certain to fit.
    const found = inner.length ? firstInteger(type) : undefined;
    return found && /\d/.test(literal.value)
      ? { type: found, certain: false }
      : undefined;
  }
  if (literal.kind === "number") return undefined;
  for (const [i, item] of literal.items.entries()) {
    const target =
      name === "array"
        ? inner[0]
        : name === "map"
          ? inner[i % 2]
          : name === "tuple"
            ? inner[i]
            : undefined;
    const found = target && misfit(target, item);
    if (found) return found;
  }
  return undefined;
}

// What a column's DEFAULT would lose, if it is a literal.
export function defaultMisfit(
  column: unknown,
  tokens: readonly EditorToken[] | undefined,
): Misfit | undefined {
  const { data_type, default_expression } = node(column);
  if (!default_expression || !data_type) return undefined;
  const type = node(data_type);
  const literal = tokens && readLiteral(tokens);
  if (literal) return misfit(type, literal);
  const found = firstInteger(type);
  return found && (!tokens || node(default_expression).type === "Literal")
    ? { type: found, certain: false }
    : undefined;
}
