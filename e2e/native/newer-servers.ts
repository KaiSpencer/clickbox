// Result types that ClickHouse servers newer than the pinned pair infer
// differently from the recorded contracts. Each entry names the setting whose
// default changed. The native suite fails on any difference that is not listed
// here, and when a listed difference stops appearing. Contracts are recorded on
// the pinned server, so remove an entry when that pin reaches its release.
const differences: ReadonlyArray<{
  // First server release with the new default.
  readonly since: string;
  readonly setting: string;
  // Case name to the column types the newer server reports.
  readonly cases: Readonly<Record<string, Readonly<Record<string, string>>>>;
}> = [
  {
    since: "26.11",
    setting: "to_start_of_interval_preserves_argument_type",
    cases: { "grafana / dashboard-time-series": { time: "DateTime64(9)" } },
  },
  {
    since: "26.12",
    setting: "optimize_if_transform_const_strings_to_lowcardinality",
    cases: { "types / literal-text": { text: "LowCardinality(String)" } },
  },
];

const release = (version: string) => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major * 100 + minor;
};

// The column types a server of this version reports differently for a case.
export function newerTypes(version: string, name: string) {
  const types: Record<string, string> = {};
  for (const { since, cases } of differences)
    if (release(version) >= release(since)) Object.assign(types, cases[name]);
  return Object.keys(types).length ? types : undefined;
}
