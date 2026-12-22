import { createTypeReaderCache } from "@clickhouse/rowbinary";
import { UnsupportedType } from "./errors.ts";
export type Scalar = string | bigint | number | boolean;
export type Value =
  | Scalar
  | null
  | readonly Value[]
  | { readonly [key: string]: Value };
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

export function validNames(names: readonly string[]) {
  return (
    names.length > 0 &&
    !names.includes("__proto__") &&
    new Set(names).size === names.length
  );
}

export interface Definition {
  kind: string;
  sql: string;
  ts: string;
  children: Definition[];
  names: string[];
  sample: string;
  accepts: (value: unknown) => boolean;
  scale?: number;
  precision?: number;
  zone?: string;
  acceptsResult?: (value: unknown) => boolean;
}

function temporal(kind: string, scale: number, result = false) {
  const date = kind === "Date" || kind === "Date32";
  const min =
    kind === "Date" || kind === "DateTime" ? "1970-01-01" : "1900-01-01";
  const max =
    kind === "Date"
      ? "2149-06-06"
      : kind === "Date32"
        ? "2299-12-31"
        : kind === "DateTime"
          ? "2106-02-07T06:28:15Z"
          : scale === 9
            ? "2262-04-11T23:47:16.854775807Z"
            : "2299-12-31T23:59:59" +
              (scale ? "." + "9".repeat(scale) : "") +
              "Z";
  const pattern = date
    ? /^\d{4}-\d\d-\d\d$/
    : new RegExp(
        "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d" +
          (scale ? "[.]\\d{" + scale + "}" : "") +
          "Z$",
      );
  return (v: unknown) => {
    if (
      typeof v !== "string" ||
      !pattern.test(v) ||
      (!result && (v < min || v > max))
    )
      return false;
    const whole = v.slice(0, date ? 10 : 19);
    const time = Date.parse(date ? whole : whole + "Z");
    if (
      !Number.isFinite(time) ||
      !new Date(time).toISOString().startsWith(whole)
    )
      return false;
    if (!result) return true;
    // A local 1900-01-01 can be 1899-12-31 UTC. Binary results carry
    // signed ticks, independent of the calendar limits for text input.
    const ticks =
      BigInt(time / 1000) * 10n ** BigInt(scale) +
      BigInt(scale ? v.slice(20, -1) : 0);
    return BigInt.asIntN(64, ticks) === ticks;
  };
}

function dense(
  value: unknown,
  check: (v: unknown, i: number) => boolean,
  length?: number,
) {
  if (
    !Array.isArray(value) ||
    (length !== undefined && value.length !== length)
  )
    return false;
  for (let i = 0; i < value.length; i++)
    if (!Object.hasOwn(value, i) || !check(value[i], i)) return false;
  return true;
}

// Limits and SKIP choose how the server stores a JSON value and which paths it
// drops. They do not change how it sends one. Typed paths do, and the server
// quotes a path that has the name of a keyword, so this never matches one.
const jsonPath = /(?:`(?:[^`\\]|\\.|``)+`|[a-zA-Z_]\w*)/.source;
const jsonArgument = `(?:max_dynamic_(?:paths|types)\\s*=\\s*\\d+|SKIP\\s+REGEXP\\s+'(?:[^'\\\\]|\\\\.)*'|SKIP\\s+${jsonPath}(?:\\.${jsonPath})*)`;
const plainJson = `JSON\\(\\s*${jsonArgument}(?:\\s*,\\s*${jsonArgument})*\\s*\\)`;
const typeTokens = new RegExp(
  /Enum(?:8|16)?\((?:'(?:[^'\\]|\\.)*'|[^')])*\)/.source +
    "|" +
    plainJson +
    /|'[A-Za-z0-9_+./-]+'|`[a-zA-Z_]\w*`|[a-zA-Z_]\w*|\d+|\S/.source,
  "g",
);

// The names of an Enum parameter, and the declaration with even spacing. Names
// with escapes other than these are refused rather than guessed.
// Every text that ClickHouse reads as a number. Decimals allow '-' and '1.0.0'.
const numeric =
  /^[+-]?(?:[\d.]*(?:e[+-]?\d+)?|inf(?:inity)?|nan(?:\(.*\))?)$/is;
const enumEntry =
  /\s*('(?:[^'\\]|\\['\\nrt]|'')*')\s*(?:=\s*(-?\d+)\s*)?(,|$)/y;
const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
function enumeration(source: string) {
  const open = source.indexOf("(");
  const body = source.slice(open + 1, -1);
  const names: string[] = [];
  const entries: string[] = [];
  enumEntry.lastIndex = 0;
  for (;;) {
    const match = enumEntry.exec(body);
    if (!match) return;
    const [, text, number, end] = match;
    names.push(
      text!
        .slice(1, -1)
        .replace(/\\(.)|''/g, (_, c?: string) => (c ? (escapes[c] ?? c) : "'")),
    );
    entries.push(text + (number === undefined ? "" : " = " + number));
    if (!end) break;
  }
  if (new Set(names).size !== names.length) return;
  // When an Enum column has no such name, ClickHouse reads '1' as the number. It
  // also reads names as numbers to compare them with a number column.
  const digits = names.find((name) => name && numeric.test(name));
  if (digits !== undefined)
    throw new UnsupportedType(
      "Enum name '" +
        digits +
        "' could match a number instead of a name. Use a String or integer parameter",
    );
  return { names, sql: source.slice(0, open + 1) + entries.join(", ") + ")" };
}

// Parse only the supported grammar. The general ClickHouse datatype parser
// normalizes away arguments even on invalid scalars such as UInt64(1).
function parse(source: string, output = false): Definition {
  function fail(): never {
    throw new UnsupportedType("Unsupported ClickHouse type: " + source);
  }
  const tokens = source.match(typeTokens) ?? [];
  let pos = 0;
  function take(t: string) {
    if (tokens[pos] !== t) return false;
    pos++;
    return true;
  }
  function expect(t: string) {
    if (!take(t)) fail();
  }
  function number() {
    const n = tokens[pos++] ?? "";
    if (!/^\d+$/.test(n)) fail();
    return Number(n);
  }
  function read(depth: number): Definition {
    if (depth > 32) fail();
    const kind = tokens[pos++] ?? fail();
    const base = { kind, sql: kind, children: [], names: [], sample: "0" };
    if (Object.hasOwn(types, kind))
      return {
        ...base,
        ...types[kind as keyof typeof types],
        sample: kind === "String" ? "" : "0",
      };
    if (output) {
      // These are result-only leaves. Reuse the container implementation
      // without widening the set of values accepted by parameter bindings.
      const result = { ...base, accepts: () => false };
      if (/^U?Int(?:128|256)$/.test(kind))
        return {
          ...result,
          ts: "bigint",
          acceptsResult: (v) => typeof v === "bigint",
        };
      if (kind === "IPv4" || kind === "IPv6")
        return {
          ...result,
          ts: "string",
          acceptsResult: (v) => typeof v === "string",
        };
      if (kind.startsWith("Enum8(") || kind.startsWith("Enum16(")) {
        resultReader(kind);
        return {
          ...result,
          kind: "Enum",
          ts: "string",
          acceptsResult: (v) => typeof v === "string",
        };
      }
      if (kind === "FixedString") {
        expect("(");
        const size = number();
        expect(")");
        if (!Number.isSafeInteger(size) || size <= 0) fail();
        return {
          ...result,
          sql: "FixedString(" + size + ")",
          precision: size,
          ts: "Uint8Array",
        };
      }
      if (kind === "Point")
        return { ...result, ts: "readonly [number, number]" };
      if (kind.startsWith("JSON(") || kind === "JSON")
        return { ...result, kind: "JSON", sql: "JSON", ts: "unknown" };
      if (kind === "Dynamic") return { ...result, ts: "unknown" };
    }
    if (!output && /^Enum(?:8|16)?\(/.test(kind)) {
      const { names, sql } = enumeration(kind) ?? fail();
      return {
        ...base,
        kind: "Enum",
        sql,
        names,
        ts: names.map((name) => JSON.stringify(name)).join(" | "),
        sample: names[0]!,
        accepts: (v) => typeof v === "string" && names.includes(v),
      };
    }
    if (!output && kind === "Identifier" && depth === 1)
      return {
        ...base,
        ts: "string",
        sample: "",
        accepts: (v) => typeof v === "string" && /^[a-z_]\w*$/i.test(v),
      };
    switch (kind) {
      case "Bool":
        return {
          ...base,
          ts: "boolean",
          accepts: (v) => typeof v === "boolean",
        };
      case "UUID":
        return {
          ...base,
          ts: "string",
          sample: "00000000-0000-0000-0000-000000000000",
          accepts: (v) =>
            typeof v === "string" &&
            /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(v),
        };
      case "Float32":
        return {
          ...base,
          ts: "number",
          accepts: (v) =>
            typeof v === "number" &&
            Number.isFinite(Math.fround(v)) &&
            (v === 0 || Math.fround(v) !== 0),
        };
      case "Date":
      case "Date32":
        return {
          ...base,
          ts: "string",
          sample: "2000-01-01",
          accepts: temporal(kind, 0),
        };
      case "DateTime":
      case "DateTime64": {
        const high = kind === "DateTime64";
        const args = take("(");
        const scale = high ? (args ? number() : 3) : 0;
        if (scale > 9) fail();
        let zone: string | undefined;
        if (args && (!high || take(","))) {
          const z = tokens[pos++] ?? fail();
          if (!z.startsWith("'") || z.length < 3) fail();
          zone = z.slice(1, -1);
        }
        if (args) expect(")");
        const params = [
          ...(high ? [String(scale)] : []),
          ...(zone ? ["'" + zone + "'"] : []),
        ];
        return {
          ...base,
          zone,
          scale,
          sql: kind + (params.length ? "(" + params.join(", ") + ")" : ""),
          ts: "string",
          sample: "2000-01-01 00:00:00",
          accepts: temporal(kind, scale),
          acceptsResult: high ? temporal(kind, scale, true) : undefined,
        };
      }
      case "Decimal":
      case "Decimal32":
      case "Decimal64":
      case "Decimal128":
      case "Decimal256": {
        expect("(");
        const precision =
          kind === "Decimal"
            ? number()
            : { Decimal32: 9, Decimal64: 18, Decimal128: 38, Decimal256: 76 }[
                kind
              ];
        if (kind === "Decimal") expect(",");
        const scale = number();
        expect(")");
        if (!precision || precision > 76 || scale > precision) fail();
        return {
          ...base,
          kind: "Decimal",
          precision,
          sql: "Decimal(" + precision + ", " + scale + ")",
          scale,
          ts: "string",
          accepts(v) {
            if (typeof v !== "string" || !/^[-+]?\d+(?:\.\d+)?$/.test(v))
              return false;
            const [whole, fraction = ""] = v.replace(/^[-+]?0*/, "").split(".");
            return (
              whole!.length <= precision - scale && fraction.length <= scale
            );
          },
        };
      }
      case "Nullable":
      case "LowCardinality":
      case "Array": {
        expect("(");
        const child = read(depth + 1);
        expect(")");
        const def = {
          ...base,
          children: [child],
          sql: kind + "(" + child.sql + ")",
        };
        if (kind === "Array")
          return {
            ...def,
            ts: "ReadonlyArray<" + child.ts + ">",
            sample: "[]",
            accepts: (v) => dense(v, child.accepts),
          };
        if (kind === "LowCardinality") {
          if (!output && !["String", "Nullable(String)"].includes(child.sql))
            fail();
          return {
            ...def,
            ts: child.ts,
            sample: child.sample,
            accepts: child.accepts,
          };
        }
        if (
          ["Array", "Map", "Tuple", "Nullable", "LowCardinality"].includes(
            child.kind,
          )
        )
          fail();
        return {
          ...def,
          ts: child.ts + " | null",
          sample: child.sample,
          accepts: (v) => v === null || child.accepts(v),
        };
      }
      case "Tuple": {
        expect("(");
        const children: Definition[] = [],
          names: string[] = [];
        do {
          if (/^[a-zA-Z_]/.test(tokens[pos + 1] ?? "")) {
            const name = tokens[pos++]!.replaceAll("`", "");
            if (!/^[a-zA-Z_]\w*$/.test(name)) fail();
            names.push(name);
          }
          children.push(read(depth + 1));
        } while (take(","));
        expect(")");
        // Its fields could be read or ordered one by one, by number.
        if (!output && children.some(hasEnum)) fail();
        if (
          names.length &&
          (!validNames(names) || names.length !== children.length)
        )
          fail();
        return {
          ...base,
          children,
          names,
          sql:
            "Tuple(" +
            children
              .map((c, i) => (names[i] ? names[i] + " " : "") + c.sql)
              .join(", ") +
            ")",
          // Decimal leaves bind as strings. Keep the numeric sample so CAST succeeds.
          sample:
            "(" +
            children
              .map((c) =>
                c.ts.startsWith("string") ? "'" + c.sample + "'" : c.sample,
              )
              .join(",") +
            ")",
          ts: names.length
            ? "{ " +
              children
                .map(
                  (c, i) =>
                    "readonly " + JSON.stringify(names[i]) + ": " + c.ts,
                )
                .join("; ") +
              " }"
            : "readonly [" + children.map((c) => c.ts).join(", ") + "]",
          accepts: (v) =>
            names.length
              ? !!v &&
                typeof v === "object" &&
                !Array.isArray(v) &&
                Object.keys(v).length === names.length &&
                names.every(
                  (n, i) =>
                    Object.hasOwn(v, n) &&
                    children[i]!.accepts((v as Record<string, unknown>)[n]),
                )
              : dense(v, (x, i) => children[i]!.accepts(x), children.length),
        };
      }
      case "Map": {
        expect("(");
        const key = read(depth + 1);
        expect(",");
        const value = read(depth + 1);
        expect(")");
        if (
          (!output && hasEnum(value)) ||
          (!(
            output &&
            (key.sql === "LowCardinality(String)" ||
              /^(IPv[46]|U?Int(128|256)|FixedString|Enum)$/.test(key.kind))
          ) &&
            !/^(String|UUID|U?Int(8|16|32|64))$/.test(key.kind))
        )
          fail();
        return {
          ...base,
          children: [key, value],
          sql: "Map(" + key.sql + ", " + value.sql + ")",
          sample: "{}",
          ts: "ReadonlyArray<readonly [" + key.ts + ", " + value.ts + "]>",
          accepts: (v) =>
            dense(v, (pair) =>
              dense(pair, (x, i) => (i ? value : key).accepts(x), 2),
            ),
        };
      }
      default:
        return fail();
    }
  }
  const result = read(1);
  if (pos !== tokens.length) fail();
  return result;
}

const cache = new Map<string, Definition>();
export function definition(name: string) {
  const found = cache.get(name);
  if (found) return found;
  const type = parse(name);
  if (cache.size >= 512) cache.delete(cache.keys().next().value!);
  cache.set(name, type);
  return type;
}
export function supported(name: string) {
  try {
    definition(name);
    return true;
  } catch {
    return false;
  }
}
export function typeOf(name: string) {
  return definition(name).ts;
}
// The HTTP client quotes strings inside containers. Bind decimal text as
// String there, and always parse timestamp inputs as UTC instants.
export function wireType(type: Definition, container = false): string {
  if (container && type.kind === "Decimal") return "String";
  if (
    (type.kind === "DateTime" || type.kind === "DateTime64") &&
    type.zone !== "UTC"
  )
    return type.kind === "DateTime"
      ? "DateTime('UTC')"
      : "DateTime64(" + type.scale + ", 'UTC')";
  if (!type.children.length) return type.sql;
  const nested = container || ["Array", "Tuple", "Map"].includes(type.kind);
  return (
    type.kind +
    "(" +
    type.children
      .map(
        (child, i) =>
          (type.names[i] ? type.names[i] + " " : "") + wireType(child, nested),
      )
      .join(", ") +
    ")"
  );
}
export function hasEnum(type: Definition): boolean {
  return type.kind === "Enum" || type.children.some(hasEnum);
}
// The type of a parameter inside the query. ClickHouse compares two Enums by
// number, so a parameter that lists its names in another order than the column
// would match the wrong rows. As text it matches by name.
export function queryType(type: Definition): string {
  if (type.kind === "Enum") return "String";
  if (!hasEnum(type)) return type.sql;
  return type.kind + "(" + queryType(type.children[0]!) + ")";
}
// Output codecs are independent of parameter validation. Never send an
// unknown wire type through as opaque bytes: the reader must know its width.
export const resultReader = createTypeReaderCache();
const outputs = new Map<string, Definition>();
export function resultDefinition(type: string): Definition {
  const cached = outputs.get(type);
  if (cached) return cached;
  let result: Definition;
  try {
    result = parse(type, true);
  } catch {
    result = opaqueResult(type);
  }
  if (outputs.size >= 512) outputs.delete(outputs.keys().next().value!);
  outputs.set(type, result);
  return result;
}
export function resultType(type: string) {
  return resultDefinition(type).ts;
}
function opaqueResult(type: string): Definition {
  // The upstream reader can also handle types with no stable application
  // representation. Never delegate typed JSON (different encoding), maps
  // (duplicate keys) or malformed declarations of our validated scalars.
  if (
    /\b(?:JSON|Map)\s*\(/.test(type) ||
    /^(?:U?Int\d+|Float\d+|String|Bool|UUID|Date(?:32)?)\(/.test(type) ||
    type === "Identifier"
  )
    throw new UnsupportedType("Unsupported ClickHouse type: " + type);
  try {
    resultReader(type);
  } catch (cause) {
    throw new UnsupportedType("Unsupported ClickHouse type: " + type, {
      cause,
    });
  }
  return {
    kind: "Opaque",
    sql: type,
    ts: "unknown",
    children: [],
    names: [],
    sample: "",
    accepts: () => false,
  };
}
export function supportsResult(type: string) {
  try {
    resultType(type);
    return true;
  } catch {
    return false;
  }
}

export function descriptionRequest(
  sql: string,
  params: Readonly<Fields>,
  samples: Readonly<Record<string, string | null>> = {},
) {
  const entries = Object.entries(params).map(
    ([key, type]) => [key, definition(type)] as const,
  );
  const query_params = Object.fromEntries(
    entries.map(([key, type]) => [
      key,
      Object.hasOwn(samples, key) ? samples[key]! : type.sample,
    ]),
  );
  return {
    query: "DESCRIBE TABLE (\n" + sql + "\n)",
    query_params,
    http: async () => {
      if (!entries.some(([, type]) => type.kind === "Tuple"))
        return query_params;
      const { httpSample } = await import("./bindings.ts");
      return Object.fromEntries(
        entries.map(([key, type]) => [
          key,
          Object.hasOwn(samples, key)
            ? samples[key]
            : type.kind === "Tuple"
              ? httpSample(type)
              : type.sample,
        ]),
      );
    },
  };
}

// Checks values as an application passes them, and binds them for HTTP.
export async function httpParameters(
  params: Readonly<Fields>,
  values: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const { parameters } = await import("./bindings.ts");
  return parameters(params).bind(values as Record<string, Value>);
}

// DESCRIBE may include unsupported types outside the explicit column list.
export function insertFields(
  table: string,
  columns: readonly string[],
  fields: readonly { name: string; type: string; default_type: string }[],
): Fields {
  return Object.fromEntries(
    columns.map((column) => {
      const field = fields.find((f) => f.name === column);
      const target = table + "." + column;
      if (!field) throw new UnsupportedType("Unknown INSERT column " + target);
      if (field.default_type && field.default_type !== "DEFAULT")
        throw new UnsupportedType(
          "Cannot insert into " + field.default_type + " column " + target,
        );
      if (!supported(field.type) || hasEnum(definition(field.type)))
        throw new UnsupportedType(
          "Unsupported INSERT type for " + target + ": " + field.type,
        );
      return [column, field.type];
    }),
  );
}
