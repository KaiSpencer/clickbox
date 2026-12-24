import { isZone, withoutRejections, zonePrefix, type Event } from "../plan.ts";
import type { Batch } from "./ranges.ts";

type Phase =
  | "pending"
  | "acknowledged"
  | "uncertain"
  | "verified"
  | "rejected"
  | "verification failed"
  | "inserting"
  | "verifying";
export type Detail = Batch & {
  index: number;
  phase: Phase;
  attempt?: string;
  durationMs?: number;
};
export const writePath = (index: number) => "v2/insert/" + index;
export const checkPath = (index: number) => "v2/check/" + index;
// The time zone in which a job without one of its own counts its days.
export const zonePath = (zone: string) => zonePrefix + zone;

// The inserts of a job that nobody has recorded the end of.
export const openWrites = (records: readonly Event[]) =>
  [
    ...Map.groupBy(
      records.filter((e) => e.path.startsWith("v2/insert/")),
      (e) => e.attempt,
    ).values(),
  ].flatMap((group) =>
    // Two commands can both have recorded the same end.
    group.some((e) => e.phase === "succeeded" || e.phase === "failed")
      ? []
      : [group[0]!],
  );

// Journal rows are unordered. Require one unambiguous attempt per interval,
// even for intervals beyond the first gap. Never repair malformed history.
export function reduceBatches(
  events: Event[],
  digest: string,
  batches: Batch[],
  followsServer = false,
) {
  const details: Detail[] = batches.map((b, index) => ({
    ...b,
    index,
    phase: "pending",
  }));
  let zone: string | undefined;
  const result = (state: string, reason?: string, resolvable = false) => ({
    state,
    zone,
    reason,
    resolvable,
    batches: details,
    completed: details.filter((b) => b.phase === "verified").length,
  });
  const blocked = (
    reason = "Inconsistent journal. Inspect batch attempts before retrying.",
  ) => result("blocked", reason);
  const base = events.filter((e) => !e.path.startsWith("reverified/"));
  // Rejected batches wrote nothing, so they do not tie the job to a schema.
  const sent = withoutRejections(base);
  const original = sent[0]?.digest ?? digest;
  if (sent.some((e) => e.digest !== original)) return blocked();
  const [revision, identity] = digest.split(":");
  if (revision !== original.split(":")[0])
    return blocked(
      "Changed job SQL, settings or range. Restore the original job.",
    );
  if (identity !== original.split(":")[1])
    return blocked(
      "Changed table identity. Inspect the replacement before planning a new job.",
    );
  const seen = new Map<string, string>();
  for (const e of events.filter((e) => !isZone(e))) {
    if (!e.attempt || (seen.has(e.attempt) && seen.get(e.attempt) !== e.path))
      return blocked();
    seen.set(e.attempt, e.path);
  }
  const groups = Map.groupBy(
    base.filter((e) => !isZone(e)),
    (e) => e.path,
  );
  // Only an insert that counts ties the job to its zone. The row of a rejected
  // one says nothing about the rows in the destination.
  const zoned = sent.filter(isZone);
  if (zoned.some((e) => !seen.get(e.attempt)!.startsWith("v2/insert/")))
    return blocked();
  if (followsServer) {
    // An append with an unknown outcome can be repeated.
    const zones = new Set(zoned.map((e) => e.path));
    if (
      zones.size > 1 ||
      zoned.some((e) => e.phase !== "accepted") ||
      (!zones.size && sent.length)
    )
      return blocked(
        "The journal does not show one time zone for this job. Inspect the copied days before retrying.",
      );
    zone = zoned[0]?.path.slice(zonePrefix.length);
  } else if (zoned.length) return blocked();
  for (const b of details) {
    const path = writePath(b.index);
    const writes = groups.get(path) ?? [];
    const checks = groups.get(checkPath(b.index)) ?? [];
    groups.delete(path);
    groups.delete(checkPath(b.index));
    const effective = withoutRejections(writes);
    if (!effective.length) {
      if (checks.length) return blocked();
      if (writes.length) b.phase = "rejected";
      continue;
    }
    const start = effective.find((e) => e.phase === "started");
    if (!start || effective.some((e) => e.attempt !== start.attempt))
      return blocked();
    b.attempt = start.attempt;
    if (effective.length === 1 && !checks.length) {
      b.phase = "uncertain";
      continue;
    }
    const ack = effective.find((e) => e.phase === "succeeded");
    if (effective.length !== 2 || !ack) return blocked();
    const passed = checks.filter((e) => e.phase === "verified");
    // Two runs can check a batch at the same time. That reads only, so both
    // count. Every row has the digest of the job by now.
    if (
      checks.some((e) => e.phase !== "failed" && e.phase !== "verified") ||
      new Set(checks.map((e) => e.attempt)).size !== checks.length
    )
      return blocked();
    b.phase = passed.length
      ? "verified"
      : checks.length
        ? "verification failed"
        : "acknowledged";
    if (ack.duration_ms !== undefined && passed[0]?.duration_ms !== undefined)
      b.durationMs = Number(ack.duration_ms) + Number(passed[0].duration_ms);
  }
  // A job that sent nothing can be created again with fewer batches or in the
  // other format. Its rejected batches then belong to none of these.
  for (const [path, rows] of groups)
    if (!withoutRejections(rows).length) groups.delete(path);
  const final = groups.get("verified");
  groups.delete("verified");
  if (
    groups.size ||
    (final &&
      (final.some((e) => e.phase !== "verified") ||
        new Set(final.map((e) => e.attempt)).size !== final.length ||
        details.some((b) => b.phase !== "verified")))
  )
    return blocked();
  // Then only the check of the whole range is missing.
  const written =
    details.length > 0 && details.every((b) => b.phase === "verified");
  const again = events.filter((e) => e.path.startsWith("reverified/"));
  if (
    again.some(
      (e) =>
        !written ||
        e.phase !== "verified" ||
        e.path !== "reverified/" + e.digest ||
        !e.digest.startsWith(revision + ":" + identity + ":"),
    ) ||
    new Set(again.map((e) => e.attempt)).size !== again.length
  )
    return blocked();
  if (digest !== original) {
    if (!written)
      return blocked(
        "Schema changed before verification. Restore the original schema.",
      );
    if (!again.some((e) => e.digest === digest))
      return result("needs verification");
    return result("verified");
  }
  if (final) return result("verified");
  if (details.some((b) => b.phase === "uncertain"))
    return result(
      "blocked",
      "Uncertain writes. Confirm the coordinator has exited and resolve each attempt.",
      true,
    );
  return result(events.length ? "paused" : "pending");
}

// Use observed parallelism because a resume can lower the worker ceiling. Do
// not count time spent paused or waiting for an operator as processing time.
export function timing(
  batches: Detail[],
  estimates: readonly ({ rows: string } | null)[] | undefined,
  running: boolean,
) {
  const weighted =
    estimates?.length === batches.length &&
    estimates.every((p) => p && p.rows !== "0");
  let workMs = 0,
    measured = 0,
    left = 0,
    active = 0;
  for (const b of batches) {
    const weight = weighted ? Number(estimates[b.index]!.rows) : 1;
    if (b.phase === "verified") {
      if (b.durationMs) {
        workMs += b.durationMs;
        measured += weight;
      }
    } else {
      left += weight;
      if (b.phase === "inserting" || b.phase === "verifying") active++;
    }
  }
  return {
    workMs,
    etaMs:
      running && active && measured
        ? Math.round((workMs * left) / measured / active)
        : null,
  };
}
