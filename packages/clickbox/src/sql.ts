import { UnsupportedType } from "./errors.ts";
export type Scalar = string | bigint | number;
export type Fields = Record<string, string>;

// Only the application representation and accepted inputs belong here.
// RowBinary owns the wire types and their readers.
const types = {
  String: {
    ts: "string",
    accepts: (value: unknown) =>
      typeof value === "string" && value.isWellFormed(),
  },
  UInt64: {
    ts: "bigint",
    accepts: (value: unknown) =>
      typeof value === "bigint" && value >= 0n && value < 2n ** 64n,
  },
  UInt32: {
    ts: "number",
    accepts: (value: unknown) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value < 2 ** 32,
  },
} as const;

export function supported(name: string): name is keyof typeof types {
  return Object.hasOwn(types, name);
}

export function definition(name: string) {
  if (!supported(name))
    throw new UnsupportedType("Unsupported ClickHouse type: " + name);
  return types[name];
}

export function typeOf(name: string) {
  return definition(name).ts;
}

export function validNames(names: readonly string[]) {
  return (
    names.length > 0 &&
    !names.includes("__proto__") &&
    new Set(names).size === names.length
  );
}

// The analyzer has established that bindings cannot affect output names.
export function descriptionRequest(sql: string, params: Readonly<Fields>) {
  return {
    query: "DESCRIBE TABLE (\n" + sql + "\n)",
    query_params: Object.fromEntries(
      Object.entries(params).map(([key, type]) => [
        key,
        type === "String" ? "" : "0",
      ]),
    ),
  };
}
