import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
export const Event = Schema.Struct({
  path: Schema.String,
  digest: Schema.String,
  attempt: Schema.String,
  table_ids: Schema.optional(Schema.String),
  duration_ms: Schema.optional(Schema.String),
  phase: Schema.Literals([
    "started",
    "succeeded",
    "unknown",
    // ClickHouse finished an INSERT, but replicas can still lack the rows.
    "confirmed",
    "failed",
    "adopted",
    "verified",
    "accepted",
    "pause",
    "identity",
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

// ClickHouse checks grants before it executes a statement, so a recognised
// ACCESS_DENIED on the target proves nothing ran. Returns the missing grant.
export function rejectedGrant(
  error: { readonly reason?: string; readonly cause: unknown },
  target: string,
  insert: boolean,
) {
  const cause = error.cause;
  if (
    error.reason === "ACCESS_DENIED" &&
    cause instanceof Error &&
    "code" in cause &&
    String(cause.code) === "497" &&
    !/while pushing to view/i.test(cause.message) &&
    /Not enough privileges\. To execute this query, it's necessary to have the grant /.test(
      cause.message,
    ) &&
    cause.message.match(/ ON \w+\.(\w+)\./)?.[1] === target &&
    (!insert || cause.message.includes("grant INSERT"))
  )
    return cause.message.match(/grant ([\w ().,]+)\./)?.[1] ?? target;
}

// ClickHouse checks this grant before it creates a dictionary. A server can also
// load the dictionary at once, and then the message can name a collection that
// something else uses. That proves nothing.
export function rejectedCollection(
  error: { readonly reason?: string; readonly cause: unknown },
  collection: string | undefined,
) {
  const { cause } = error;
  if (
    error.reason !== "ACCESS_DENIED" ||
    !(cause instanceof Error) ||
    !("code" in cause) ||
    String(cause.code) !== "497"
  )
    return undefined;
  const named =
    /Not enough privileges\. To execute this query, it's necessary to have the grant NAMED COLLECTION ON (`?)([^`\s]+)\1\.(?:\s|$)/.exec(
      cause.message,
    )?.[2];
  return named !== undefined && named === collection
    ? "NAMED COLLECTION ON " + named
    : undefined;
}

// Proven rejections did not execute. Drop only matching started and failed
// pairs before comparing history. Resolving an attempt adds the proof after an
// unknown outcome was recorded. The same proof can be there twice, because the
// record of the first command can arrive after `migrate resolve` or a second
// resolve can run at the same time.
const ended = (
  group: readonly Event[],
  proof: Event["phase"],
  others: readonly Event["phase"][],
) => {
  const count = (phase: Event["phase"]) =>
    group.filter((e) => e.phase === phase).length;
  return (
    count("started") === 1 &&
    count(proof) > 0 &&
    // Two commands can both record that an INSERT finished.
    others.every((phase) => phase === "confirmed" || count(phase) <= 1) &&
    group.every((e) => ["started", proof, ...others].includes(e.phase))
  );
};
// The time zone in which an insert of a backfill counted its days. The row has
// the attempt of that insert and is written just before its start.
export const zonePrefix = "v2/zone/";
export const isZone = (e: Event) =>
  e.path.startsWith(zonePrefix) || e.path.includes("/" + zonePrefix);
/** Attempts that only wait for the replicas. No statement ever has such an ID. */
export const neverSent = "ready-";
export const withoutRejections = (history: readonly Event[]) =>
  [...Map.groupBy(history, (e) => e.attempt).values()].flatMap((group) => {
    // Also if one of its rows is missing or arrives late.
    if (group[0]!.attempt.startsWith(neverSent)) return [];
    // Without a start, the insert of a zone was never sent.
    const rows = group.filter((e) => !isZone(e));
    const first = rows[0];
    if (
      !first ||
      (rows.every((e) => e.path === first.path && e.digest === first.digest) &&
        ended(rows, "failed", ["unknown"]))
    )
      return [];
    return group;
  });

// Attempts that a process neither planned from nor made, open or finished.
export const newEvents = (
  history: readonly Event[],
  known: ReadonlySet<string>,
) =>
  withoutRejections(history).filter(
    (e) => !known.has(e.attempt) && e.phase !== "identity",
  );
export const newAttempts = (...args: Parameters<typeof newEvents>) =>
  newEvents(...args).length > 0;

// One success pins the checksum of every file in the migration.
export const pinned = (history: readonly Event[], digest: string) =>
  history.some(
    (e) =>
      e.digest === digest &&
      (e.phase === "succeeded" || e.phase === "verified"),
  );

// What to do after ClickHouse rejects a CREATE or a setting. Without a readable journal,
// earlier statements may have run, so do not say the files can change.
export const correction = (pinned: boolean | undefined) =>
  pinned
    ? "Earlier statements in this migration already ran, so its files cannot change. Correct the target"
    : pinned === undefined
      ? "The journal could not be read, so earlier statements in this migration may have run. Correct the target, or change the migration only if none of its statements ran"
      : "Correct the migration or the target";

/**
 * Changes of a table that a person called done with `migrate resolve --repaired`.
 * Only such an attempt has a version, and names a table once it is verified.
 */
export const statedBy = (history: readonly Event[]) =>
  new Set(
    history
      .filter(
        (e) =>
          e.phase === "verified" && e.table_ids && /:v\d+(:|$)/.test(e.attempt),
      )
      .map((e) => e.path),
  );

const revision = (event: Event) => Number(event.attempt.split(":")[0]);
export const byRevision = (a: Event, b: Event) => revision(a) - revision(b);

/**
 * Two runs of `migrate adopt --apply` can record the same baseline, if the row of
 * the first one arrives late. It only states a fact, so equal ones count once.
 * Everything that they state must be equal.
 */
export const withoutCopies = (history: readonly Event[]) =>
  history.filter(
    (event, i) =>
      event.phase !== "adopted" ||
      !history
        .slice(0, i)
        .some(
          (e) =>
            e.phase === "adopted" &&
            e.path === event.path &&
            e.digest === event.digest &&
            e.table_ids === event.table_ids,
        ),
  );

// Journal reads are unordered. An incomplete attempt blocks replay, even if
// the database may have committed the statement before losing the response.
export function plan<S extends Step>(
  source: S[],
  history: readonly Event[],
): Result.Result<S[], DivergentHistory | UnresolvedAttempt> {
  // Any earlier success still pins the whole file digest.
  // Identity acknowledgements annotate an already applied step. They never
  // count as execution or resolve an unfinished attempt.
  const annotations = history.filter((e) => e.phase === "identity");
  const effective = withoutRejections(
    history.filter((e) => e.phase !== "identity"),
  );
  const original = source;
  const byPath = Map.groupBy(effective, (e) => e.path);
  // A single journal write acknowledges all statements in an accepted file.
  for (const event of effective) {
    if (event.phase !== "accepted" || !/^\d{14}_accept_drift$/.test(event.path))
      continue;
    const prefix = event.path + "/migration.sql#";
    const accepted = source.filter((s) => s.path.startsWith(prefix));
    if (
      byPath.get(event.path)?.length !== 1 ||
      accepted.length < 2 ||
      accepted.some((s) => s.digest !== event.digest || byPath.has(s.path))
    )
      return Result.fail(new DivergentHistory({ path: event.path }));
    byPath.delete(event.path);
    for (const step of accepted) byPath.set(step.path, [event]);
  }
  // One acknowledged event covers the entire immutable baseline. Never
  // simulate execution of individual DDL statements on an existing target.
  const adopted = withoutCopies(history).filter((e) => e.phase === "adopted");
  const baseline = adopted[0];
  if (baseline) {
    const dir = baseline.path + "/";
    const prefix = source.filter((step) => step.path.startsWith(dir));
    if (
      adopted.length !== 1 ||
      byPath.get(baseline.path)?.some((e) => e.phase !== "adopted") ||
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
    const events = all;
    if (
      events.length === 1 &&
      events[0]!.phase === "accepted" &&
      /^\d{14}_accept_drift\/migration\.sql(?:#\d+)?$/.test(path)
    )
      continue;
    const attempt = events[0]!.attempt;
    if (
      events.every((e) => e.attempt === attempt) &&
      // Two proofs that name different tables cannot both be right.
      new Set(events.flatMap((e) => e.table_ids || [])).size < 2 &&
      ended(events, "verified", ["unknown", "confirmed", "succeeded"])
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
  const pending = source.slice(paths.length);
  if (!annotations.length) return Result.succeed(pending);
  const applied = new Map(
    original
      .slice(0, original.length - pending.length)
      .map((s) => [s.path, s.digest]),
  );
  for (const [path, group] of Map.groupBy(annotations, (e) => e.path)) {
    for (const [index, event] of group.sort(byRevision).entries())
      if (
        !event.table_ids ||
        applied.get(path) !== event.digest ||
        revision(event) !== index + 1
      )
        return Result.fail(new DivergentHistory({ path }));
  }
  return Result.succeed(pending);
}
