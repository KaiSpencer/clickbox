// Edits for the guided example and the parity tests. Each edit replaces the
// first occurrence of `from` in a project file. Expected results live in tests.
export const scenarios = [
  {
    id: "widen-duration",
    title: "Widen spans.duration_ms to UInt64",
    edits: [["schema/spans.sql", "duration_ms UInt32", "duration_ms UInt64"]],
  },
  {
    id: "repair-binding",
    title: "Bind durationMs as UInt64",
    after: "widen-duration",
    edits: [
      [
        "commands/record-span.sql",
        "{durationMs:UInt32}",
        "{durationMs:UInt64}",
      ],
    ],
  },
  {
    id: "repair-callers",
    title: "Pass durations as bigint",
    after: "repair-binding",
    edits: [
      ["commands/record-span.ts", "durationMs: 84", "durationMs: 84n"],
      ["commands/import-spans.ts", "duration_ms: 84", "duration_ms: 84n"],
    ],
  },
  {
    id: "rename-name",
    title: "Rename events.name to display_name",
    edits: [["schema/events.sql", "name String", "display_name String"]],
  },
  {
    id: "drop-name",
    title: "Drop events.name",
    edits: [["schema/events.sql", ",\n    name String", ""]],
  },
  {
    id: "add-column",
    title: "Add events.region",
    edits: [
      ["schema/events.sql", "name String", "name String,\n    region String"],
    ],
  },
  {
    id: "add-column-default",
    title: "Add events.region with a default",
    edits: [
      [
        "schema/events.sql",
        "name String",
        "name String,\n    region String DEFAULT 'eu'",
      ],
    ],
  },
  {
    id: "widen-units",
    title: "Widen usage_events.units to UInt64",
    edits: [["schema/usage_events.sql", "units UInt32", "units UInt64"]],
  },
  {
    id: "syntax-error",
    title: "Missing comma",
    edits: [["schema/spans.sql", "duration_ms UInt32,", "duration_ms UInt32"]],
  },
  {
    id: "storage-policy",
    title: "Unsupported storage policy",
    edits: [
      [
        "schema/events.sql",
        "ORDER BY (workspace_id, id)",
        "ORDER BY (workspace_id, id)\nSETTINGS storage_policy = 'tiered'",
      ],
    ],
  },
  {
    id: "key-type",
    title: "Change a sorting key column type",
    edits: [["schema/events.sql", "\n    id UInt64,", "\n    id UInt32,"]],
  },
];

// Returns a copy of `files` with the scenario and its predecessors applied.
export function applyScenario(files, id) {
  const scenario = scenarios.find((s) => s.id === id);
  if (!scenario) throw Error("Unknown scenario " + id);
  const result = scenario.after
    ? applyScenario(files, scenario.after)
    : { ...files };
  for (const [path, from, to] of scenario.edits) {
    const text = result[path];
    if (text === undefined || !text.includes(from))
      throw Error(scenario.id + ": cannot find " + JSON.stringify(from));
    result[path] = text.replace(from, () => to);
  }
  return result;
}
