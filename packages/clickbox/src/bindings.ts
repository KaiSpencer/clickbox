import { TupleParam } from "@clickhouse/client";
import { InvalidParameter } from "./errors.ts";
import { definition, type Fields, type Definition, type Value } from "./sql.ts";

// The pinned driver serializes Map.entries(). Keep the original sequence,
// including repeated keys, until it has written the native parameter.
class MapParameter extends Map<unknown, unknown> {
  private readonly pairs: [unknown, unknown][];
  constructor(pairs: [unknown, unknown][]) {
    super();
    this.pairs = pairs;
  }
  override entries() {
    return this.pairs.values();
  }
}

function bindValue(type: Definition, value: Value): unknown {
  if (value === null) return null;
  const { kind, children, names } = type;
  switch (kind) {
    case "Nullable":
    case "LowCardinality":
      return bindValue(children[0]!, value);
    case "Array":
      return (value as readonly Value[]).map((v) => bindValue(children[0]!, v));
    case "Tuple":
      return new TupleParam(
        children.map((c, i) =>
          bindValue(
            c,
            names.length
              ? (value as Record<string, Value>)[names[i]!]!
              : (value as readonly Value[])[i]!,
          ),
        ),
      );
    case "Map":
      return new MapParameter(
        (value as readonly [Value, Value][]).map(([k, v]) => [
          bindValue(children[0]!, k),
          bindValue(children[1]!, v),
        ]),
      );
    case "DateTime":
    case "DateTime64":
      return String(value).replace("T", " ").slice(0, -1);
    case "Decimal":
      return String(value).replace(/^\+/, "");
    default:
      return value;
  }
}
// chDB accepts a textual tuple. HTTP needs a TupleParam to avoid escaping
// its quotes twice. Empty collections need no element samples.
export function httpSample(type: Definition): unknown {
  switch (type.kind) {
    case "Tuple":
      return new TupleParam(type.children.map(httpSample));
    case "Array":
      return [];
    case "Map":
      return new Map();
    case "Nullable":
    case "LowCardinality":
      return httpSample(type.children[0]!);
    default:
      return type.ts === "string" || type.kind === "Enum" ? type.sample : 0;
  }
}

// Only walk the failed path on invalid input. Never include values in errors.
export function invalidValue(
  type: Definition,
  value: unknown,
  path: string,
): InvalidParameter {
  if (Array.isArray(value) && type.kind === "Array") {
    for (let i = 0; i < value.length; i++) {
      const child = type.children[0]!;
      if (!child.accepts(value[i]))
        return invalidValue(child, value[i], path + "[" + i + "]");
    }
  }
  if (type.kind === "Map" && Array.isArray(value)) {
    for (const [i, pair] of value.entries()) {
      if (!Array.isArray(pair) || pair.length !== 2) break;
      for (const [j, child] of type.children.entries()) {
        if (!child.accepts(pair[j]))
          return invalidValue(child, pair[j], path + "[" + i + "][" + j + "]");
      }
    }
  }
  if (type.kind === "Tuple" && value && typeof value === "object") {
    for (const [i, child] of type.children.entries()) {
      const name = type.names[i];
      const item = (value as Record<string, unknown>)[name ?? i];
      if (!child.accepts(item))
        return invalidValue(
          child,
          item,
          path + (name ? "." + name : "[" + i + "]"),
        );
    }
  }
  return new InvalidParameter("Expected " + type.sql + " for " + path);
}
export function parameters(fields: Fields) {
  const params = Object.freeze(fields);
  const bindings = Object.entries(params).map(([key, type]) => ({
    key,
    descriptor: definition(type),
  }));
  function bind(values: Record<string, Value>) {
    return Object.fromEntries(
      bindings.map(({ key, descriptor }) => {
        const value =
          values && Object.hasOwn(values, key) ? values[key] : undefined;
        if (value === undefined || !descriptor.accepts(value))
          throw invalidValue(descriptor, value, key);
        return [key, bindValue(descriptor, value)];
      }),
    );
  }
  return { params, bind };
}
