import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
export const Event = Schema.Struct({
  path: Schema.String,
  digest: Schema.String,
  attempt: Schema.String,
  phase: Schema.Literals(["started", "succeeded", "unknown"]),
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
export function plan(
  source: Step[],
  history: readonly Event[],
): Result.Result<Step[], DivergentHistory | UnresolvedAttempt> {
  const byPath = Map.groupBy(history, (event) => event.path);
  const paths = [...byPath.keys()].sort();
  for (const [i, path] of paths.entries()) {
    const step = source[i];
    const events = byPath.get(path)!;
    if (
      !step ||
      step.path !== path ||
      events.some((e) => e.digest !== step.digest)
    )
      return Result.fail(new DivergentHistory({ path }));
    const attempt = events[0]!.attempt;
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
