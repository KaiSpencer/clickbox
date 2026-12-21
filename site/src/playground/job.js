// The backfill in chapter 03: a materialized view that counts events per
// workspace, and the job that fills in the rows from before it existed.
// `clickbox backfill create` writes the same SQL. The parity test checks it.
export const job = "workspace_counts";
export const bounds = [
  [0, 25],
  [25, 50],
];
export const view = `CREATE MATERIALIZED VIEW workspace_counts_mv
TO workspace_counts AS
SELECT workspace_id, count() AS events
FROM events
GROUP BY workspace_id`;
const filter = "workspace_id >= {from:UInt64} AND workspace_id < {to:UInt64}";
const counted =
  "SELECT workspace_id, count() AS events FROM events WHERE " +
  filter +
  " GROUP BY workspace_id";
const stored =
  "SELECT workspace_id, events FROM workspace_counts WHERE " + filter;
export const insert =
  "INSERT INTO workspace_counts (workspace_id, events) " + counted;
export const verify =
  "SELECT NOT EXISTS (" +
  counted +
  " EXCEPT ALL " +
  stored +
  ") AND NOT EXISTS (" +
  stored +
  " EXCEPT ALL " +
  counted +
  ") AS ok";

// The commands in order, and the label of the button that runs each one.
export const steps = [
  {
    label: "Create backfill",
    args: "create workspace_counts --view workspace_counts_mv --from 0 --to 50 --strategy range --batch-size 25",
  },
  {
    label: "Run first batch",
    args: "run workspace_counts --ingestion-paused --batches 1",
  },
  {
    label: "Resume",
    args: "resume workspace_counts --ingestion-paused",
  },
];
export const created = (directory) =>
  ["Created " + directory + "/backfills/" + job, insert, verify].join("\n");
// What `run` and `resume` print at a terminal after copying one more batch.
// `attempts` holds the ID of each finished batch.
export function progress(attempts, elapsedMs, failed) {
  const done = attempts.length;
  const seconds = Math.ceil(elapsedMs / 1000);
  const batch =
    "Batch " +
    (done - 1) +
    " verified · " +
    done +
    "/" +
    bounds.length +
    " · " +
    Math.round(elapsedMs / 1000) +
    "s elapsed";
  if (failed)
    return (
      batch +
      "\n" +
      job +
      ": Full-range verification failed. Fix the data and resume without reinserting."
    );
  return [
    batch,
    [
      job,
      done === bounds.length ? "verified" : "paused",
      done + "/" + bounds.length + " batches",
      "concurrency 1",
      seconds + "s elapsed",
    ].join(" · "),
    ...bounds.map(
      ([from, to], i) =>
        i +
        "  [" +
        from +
        ", " +
        to +
        ")  " +
        (attempts[i] ? "verified  " + attempts[i] : "pending"),
    ),
  ].join("\n");
}
