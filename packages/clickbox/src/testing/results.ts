import { inspect } from "node:util";

type Row = Readonly<Record<string, unknown>>;
export type ComparisonOptions = { ordered?: boolean; key?: readonly string[] };

// Type tags keep bigint, non-finite floats, byte arrays and decimal text
// distinct. Object property order is irrelevant, array order is significant.
function encode(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number")
    return Object.is(value, -0) ? "-0" : String(value);
  if (typeof value === "bigint") return value + "n";
  if (typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (value instanceof Uint8Array)
    return "bytes:" + Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return "[" + value.map(encode).join(",") + "]";
  if (
    typeof value === "object" &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value))
  ) {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + encode((value as Row)[k]))
        .join(",") +
      "}"
    );
  }
  throw TypeError("Expected a decoded Clickbox result value");
}

export function compareResults(
  actual: readonly Row[],
  expected: readonly Row[],
  options: ComparisonOptions = {},
) {
  const { key = [], ordered = false } = options;
  if (ordered && key.length) throw Error("Choose ordered or keyed comparison");
  function identity(row: Row) {
    return Object.fromEntries(
      key.map((k) => {
        if (!Object.hasOwn(row, k)) throw Error("Missing result key " + k);
        return [k, row[k]];
      }),
    );
  }
  const duplicates = new Set<string>();
  function keys(rows: readonly Row[]) {
    const seen = new Set<string>();
    for (const row of rows) {
      const id = encode(identity(row));
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
  }
  if (key.length) {
    keys(actual);
    keys(expected);
  }
  const keyed = key.length > 0 && !duplicates.size;
  const index = (row: Row, i: number) =>
    ordered ? String(i) : encode(keyed ? identity(row) : row);
  const pending = new Map<string, Row[]>();
  expected.forEach((row, i) => {
    const id = index(row, i);
    const group = pending.get(id);
    if (group) group.push(row);
    else pending.set(id, [row]);
  });
  const unexpected: Row[] = [];
  const changed: {
    key: Row;
    column: string;
    expected: unknown;
    actual: unknown;
  }[] = [];
  actual.forEach((row, i) => {
    const other = pending.get(index(row, i))?.pop();
    if (!other) {
      unexpected.push(row);
      return;
    }
    if (!keyed && !ordered) return;
    for (const column of new Set([
      ...Object.keys(row),
      ...Object.keys(other),
    ])) {
      if (
        !Object.hasOwn(row, column) ||
        !Object.hasOwn(other, column) ||
        encode(row[column]) !== encode(other[column])
      ) {
        changed.push({
          key: keyed ? identity(row) : { index: i },
          column,
          expected: other[column],
          actual: row[column],
        });
      }
    }
  });
  const missing = Array.from(pending.values()).flat();
  // Unordered ClickHouse reads can also reorder the failure report.
  if (!ordered) {
    const byValue = (a: unknown, b: unknown) => {
      const left = encode(a),
        right = encode(b);
      return left < right ? -1 : left > right ? 1 : 0;
    };
    missing.sort(byValue);
    unexpected.sort(byValue);
    changed.sort(
      (a, b) => byValue(a.key, b.key) || byValue(a.column, b.column),
    );
  }
  return {
    equal: !changed.length && !missing.length && !unexpected.length,
    changed,
    missing,
    unexpected,
    duplicateKeys: [...duplicates].sort(),
  };
}

export function assertEquivalent(
  actual: readonly Row[],
  expected: readonly Row[],
  options?: ComparisonOptions,
) {
  const diff = compareResults(actual, expected, options);
  if (!diff.equal)
    throw Error(
      "Results differ: " +
        diff.changed.length +
        " changed fields, " +
        diff.missing.length +
        " missing rows, " +
        diff.unexpected.length +
        " unexpected rows\n" +
        (diff.duplicateKeys.length
          ? "Duplicate keys, compared full rows instead.\n"
          : "") +
        inspect(diff, {
          depth: 6,
          maxArrayLength: 10,
          maxStringLength: 200,
          sorted: true,
        }),
    );
}
