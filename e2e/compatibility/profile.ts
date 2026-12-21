import { isDeepStrictEqual } from "node:util";

import range from "../../compatibility.json" with { type: "json" };
export const pins: Record<string, { version: string; digest: string }> =
  range.pins;
export const versions = {
  embedded: range.embedded.clickhouse,
  server: pins[range.reference]!.version,
};
export const baseline = {
  enable_analyzer: 1,
  join_use_nulls: 0,
  aggregate_functions_null_for_empty: 0,
  output_format_binary_encode_types_in_binary_format: 0,
  output_format_json_quote_64bit_integers: 0,
} as const;
export const profileQuery = [
  "SELECT version() AS version, timezone() AS zone",
  ...Object.keys(baseline).map(
    (key) => "toUInt8(getSetting('" + key + "')) AS " + key,
  ),
].join(", ");

export function verifyProfile(
  result: unknown,
  engine: keyof typeof versions,
  context: string,
  quotedIntegers = false,
) {
  const expected = {
    version: versions[engine],
    zone: "UTC",
    ...baseline,
    output_format_json_quote_64bit_integers: Number(quotedIntegers),
  };
  if (!isDeepStrictEqual(result, [expected]))
    throw Error(
      context +
        " " +
        engine +
        " expected " +
        JSON.stringify(expected) +
        " observed " +
        JSON.stringify(result),
    );
}

// Avoid assertion diffs containing actual parameters or row payloads.
export function same(actual: unknown, expected: unknown, context: string) {
  if (!isDeepStrictEqual(actual, expected)) throw Error(context + " mismatch");
}
