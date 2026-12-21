import type { Query } from "./index.ts";

/** Export an array of these declarations from benchmarks/*.bench.ts. */
export function bench<P, R>(
  name: string,
  query: Query<P, R>,
  params: NoInfer<P>,
  options: { ordered?: boolean; results?: "equal" | "ignore" | "report" } = {},
) {
  return { name, query, params, ...options };
}
export function fixture(
  table: string,
  source: string,
  { rows = 100_000 }: { rows?: number } = {},
) {
  return { table, source, rows };
}
