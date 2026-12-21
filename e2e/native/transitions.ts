import { series } from "../../scripts/server-series.ts";
import { versions } from "../compatibility/profile.ts";
import range from "../../compatibility.json" with { type: "json" };

export const transitions = [
  {
    since: "26.11",
    setting: "to_start_of_interval_preserves_argument_type",
    name: "dashboard-time-series",
    column: "time",
    before: "DateTime",
    after: "DateTime64(9)",
  },
  {
    since: "26.12",
    setting: "optimize_if_transform_const_strings_to_lowcardinality",
    name: "literal-text",
    column: "text",
    before: "String",
    after: "LowCardinality(String)",
  },
];

type Columns = Record<string, string>;
function release(version: string) {
  const value = series(version);
  if (!value) throw Error("Invalid engine version " + version);
  return value;
}
export function validateTransitions(contracts: Record<string, Columns>) {
  const seen = new Set<string>();
  for (const { name, column, before, after, since } of transitions) {
    const key = name + "." + column;
    const reference =
      release(versions.server) >= release(since) ? after : before;
    if (
      seen.has(key) ||
      contracts[name]?.[column] !== reference ||
      before === after ||
      release(since) <=
        Math.min(release(range.minimum), release(versions.embedded))
    )
      throw Error("Invalid or obsolete transition " + key);
    seen.add(key);
  }
}

// Preserve identity when the recorded contract should still be accepted.
export function typesFor(version: string, name: string, columns: Columns) {
  let result = columns;
  for (const t of transitions) {
    if (t.name !== name) continue;
    const type = release(version) >= release(t.since) ? t.after : t.before;
    if (type !== columns[t.column]) result = { ...result, [t.column]: type };
  }
  return result;
}
