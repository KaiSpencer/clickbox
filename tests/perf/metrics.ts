import { readFileSync } from "node:fs";

export const ms = (value: number) => Number(value.toFixed(3));
export function stats(samples: number[]) {
  if (!samples.length) throw new Error("Expected at least one sample");
  const sorted = samples.toSorted((a, b) => a - b);
  const n = sorted.length;
  return {
    p50: ms(
      (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2,
    ),
    p95: ms(sorted[Math.ceil(n * 0.95) - 1]!),
  };
}

export function baseline<T>(args: string[]): T | undefined {
  const index = args.indexOf("--baseline");
  if (index === -1) return;
  const [, path] = args.splice(index, 2);
  if (!path) throw Error("Expected a JSON file after --baseline");
  return JSON.parse(readFileSync(path, "utf8"));
}

// Subtract the union of direct child intervals. Nested and parallel spans
// must not be charged twice. Inputs and output use trace microseconds.
type Interval = { ts: number; dur: number };
export function exclusive(parent: Interval, children: Interval[]) {
  let cursor = parent.ts;
  const end = parent.ts + parent.dur;
  let covered = 0;
  for (const child of children.toSorted((a, b) => a.ts - b.ts)) {
    const until = Math.min(end, child.ts + child.dur);
    covered += Math.max(0, until - Math.max(child.ts, cursor));
    cursor = Math.max(cursor, until);
  }
  return Math.max(0, parent.dur - covered);
}
