import type { MigrationSteps } from "./source.ts";

// Only after validation, and only in disposable chDB sessions. A sequence
// of ordinary additions can share one metadata rewrite. Leave other column
// clauses, which can use a column added just before, comments,
// conditional additions and position-dependent edits on their original path.
const addition =
  /^\s*ALTER\s+TABLE\s+\w+\s+(ADD\s+COLUMN\s+(\w+)\s+(?:(?!\b(?:DEFAULT|MATERIALIZED|ALIAS|EPHEMERAL|COMMENT|CODEC|STATISTICS|TTL|COLLATE|SETTINGS)\b)[\w(),\s])+(?:DEFAULT\s+(?:'\w*'|\d+))?)\s*;?\s*$/i;

// A step in alone keeps its own path, because something is checked after it.
export function replayBatches(
  steps: MigrationSteps,
  alone: ReadonlySet<string> = new Set(),
): MigrationSteps {
  const result: MigrationSteps = [];
  for (let i = 0; i < steps.length;) {
    const first = steps[i]!;
    const clauses: string[] = [];
    const names = new Set<string>();
    let bytes = 0;
    for (let j = i; j < steps.length && clauses.length < 512; j++) {
      const step = steps[j]!;
      if (step.kind !== "addColumn" || step.target !== first.target) break;
      if (alone.has(step.path)) break;
      const match = addition.exec(step.sql);
      if (
        !match ||
        /\b(?:IF|FIRST|AFTER)\b/i.test(match[1]!) ||
        names.has(match[2]!)
      )
        break;
      bytes += step.sql.length;
      if (bytes > 100_000) break;
      clauses.push(match[1]!);
      names.add(match[2]!);
    }
    if (clauses.length < 2) {
      result.push(first);
      i++;
    } else {
      result.push({
        ...first,
        sql: "ALTER TABLE " + first.target + " " + clauses.join(", ") + ";",
      });
      i += clauses.length;
    }
  }
  return result;
}
