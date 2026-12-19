import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
export const Event = Schema.Struct({
  path: Schema.String,
  digest: Schema.String,
  attempt: Schema.String,
  duration_ms: Schema.optional(Schema.String),
  phase: Schema.Literals([
    "started",
    "succeeded",
    "unknown",
    "failed",
    "adopted",
    "verified",
    "accepted",
    "pause",
  ]),
});
export type Event = typeof Event.Type;
export type Step = { path: string; digest: string; sql: string };

export class DivergentHistory extends Schema.TaggedError<DivergentHistory>()(
  "DivergentHistory",
  { path: Schema.String },
) {}
export class UnresolvedAttempt extends Schema.TaggedError<UnresolvedAttempt>()(
  "UnresolvedAttempt",
  { path: Schema.String, attempt: Schema.String },
) {}

// Journal reads are unordered. An incomplete attempt blocks replay, even if
// the database may have committed the statement before losing the response.
export function plan<S extends Step>(
  source: S[],
  history: readonly Event[],
): Result.Result<S[], DivergentHistory | UnresolvedAttempt> {
  const byPath = Map.groupBy(history, (event) => event.path);
  // One acknowledged event covers the entire immutable baseline. Never
  // simulate execution of individual DDL statements on an existing target.
  const adopted = history.filter((e) => e.phase === "adopted");
  const baseline = adopted[0];
  if (baseline) {
    const dir = baseline.path + "/";
    const prefix = source.filter((step) => step.path.startsWith(dir));
    if (
      adopted.length !== 1 ||
      byPath.get(baseline.path)?.length !== 1 ||
      !/^\d{14}_adopt$/.test(baseline.path) ||
      !prefix.length ||
      prefix.some(
        (step, i) => step !== source[i] || step.digest !== baseline.digest,
      )
    )
      return Result.fail(new DivergentHistory({ path: baseline.path }));
    byPath.delete(baseline.path);
    source = source.slice(prefix.length);
  }
  const paths = [...byPath.keys()].sort();
  for (const [i, path] of paths.entries()) {
    const step = source[i];
    const all = byPath.get(path)!;
    if (
      !step ||
      step.path !== path ||
      all.some((e) => e.digest !== step.digest)
    )
      return Result.fail(new DivergentHistory({ path }));
    // Only an exact started/failed pair proves an attempt is retryable.
    const events = [...Map.groupBy(all, (e) => e.attempt).values()].flatMap(
      (group) =>
        group.length === 2 &&
        group.some((e) => e.phase === "started") &&
        group.some((e) => e.phase === "failed")
          ? []
          : group,
    );
    if (!events.length)
      return i === paths.length - 1
        ? Result.succeed(source.slice(i))
        : Result.fail(new DivergentHistory({ path }));
    if (
      events.length === 1 &&
      events[0]!.phase === "accepted" &&
      /^\d{14}_accept_drift\/migration\.sql$/.test(path)
    )
      continue;
    const attempt = events[0]!.attempt;
    if (
      events.some((e) => e.phase === "verified") &&
      events.every((e) => e.attempt === attempt) &&
      ["started,verified", "started,unknown,verified"].includes(
        events
          .map((e) => e.phase)
          .sort()
          .join(","),
      )
    )
      continue;
    if (
      events.length !== 2 ||
      events.some((e) => e.attempt !== attempt) ||
      !events.some((e) => e.phase === "started") ||
      !events.some((e) => e.phase === "succeeded")
    )
      return Result.fail(new UnresolvedAttempt({ path, attempt }));
  }
  return Result.succeed(source.slice(paths.length));
}
