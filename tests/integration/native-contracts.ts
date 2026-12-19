import type { cases } from "../../e2e/native/corpus.ts";

// Independent, deliberately finite oracle for fixture types. Never import
// the production mapper here, or a regression would update both sides.
function ts(type: string): string {
  const nested = /^(Nullable|LowCardinality|Array)\((.*)\)$/.exec(type);
  if (nested) {
    const child = ts(nested[2]!);
    return nested[1] === "Nullable"
      ? child + " | null"
      : nested[1] === "Array"
        ? "ReadonlyArray<" + child + ">"
        : child;
  }
  if (/^U?Int(64|128|256)$/.test(type)) return "bigint";
  if (/^(U?Int(8|16|32)|Float(32|64))$/.test(type)) return "number";
  if (
    /^(String|Identifier|IPv[46]|Date|DateTime(64)?(\(.*\))?|Decimal\(.*\)|Enum8\(.*\))$/.test(
      type,
    )
  )
    return "string";
  switch (type) {
    case "Dynamic":
    case "JSON":
    case "Variant(String, UInt64)":
      return "unknown";
    case "FixedString(2)":
    case "FixedString(4)":
      return "Uint8Array";
    case "Point":
      return "readonly [number,number]";
    case "Tuple(a UInt64, b Nullable(String))":
      return "{readonly a:bigint;readonly b:string|null}";
    case "Map(String, Nullable(UInt64))":
      return "ReadonlyArray<readonly [string,bigint|null]>";
    case "Map(LowCardinality(String), String)":
      return "ReadonlyArray<readonly [string,string]>";
    default:
      throw Error("Declare the expected TypeScript representation of " + type);
  }
}
function fields(columns: Record<string, string>) {
  return (
    "{" +
    Object.entries(columns)
      .map(([k, v]) => JSON.stringify(k) + ":" + ts(v))
      .join(",") +
    "}"
  );
}
export function contracts(fixtures: typeof cases) {
  return (
    `
 type Equal<A,B> = (<T>()=>T extends A?1:2) extends (<T>()=>T extends B?1:2)?true:false;
 type Assert<T extends true> = T;
 ` +
    fixtures
      .map(({ name, offline, inputs }, i) => {
        const path = JSON.stringify("./" + name + ".query.sql");
        const row =
          name === "identifier" ? "Record<string,unknown>" : fields(offline);
        return `type Row${i}=Assert<Equal<import(${path}).Row,${row}>>;
 type Params${i}=Assert<Equal<import(${path}).Params,${fields(inputs)}>>;\n`;
      })
      .join("")
  );
}
