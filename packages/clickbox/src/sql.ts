import { UnsupportedType } from "./errors.ts";
export type Scalar = string | bigint | number;
export type Fields = Record<string, string>;

// Only the application representation and accepted inputs belong here.
// RowBinary owns the wire types and their readers.
function integer(min: number, max: number) {
  return {
    ts: "number",
    accepts: (value: unknown) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= min &&
      value <= max,
  } as const;
}
const types = {
  UInt8: integer(0, 255),
  UInt16: integer(0, 65535),
  UInt32: integer(0, 2 ** 32 - 1),
  Int8: integer(-128, 127),
  Int16: integer(-32768, 32767),
  Int32: integer(-(2 ** 31), 2 ** 31 - 1),
  Int64: {
    ts: "bigint",
    accepts: (value: unknown) =>
      typeof value === "bigint" && value >= -(2n ** 63n) && value < 2n ** 63n,
  },
  Float64: {
    ts: "number",
    accepts: (value: unknown) =>
      typeof value === "number" && Number.isFinite(value),
  },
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
