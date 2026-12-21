# Backfills

A new materialized view only processes rows inserted after it exists. A backfill populates its destination with historical rows in bounded batches that you can pause, resume and verify. A later [migration](migrations.md) can require a verified backfill before it runs.

Deployment and backfills are separate operations. Applying a migration never starts a backfill, and nothing runs a job until you ask.

> [!WARNING]
> Clickbox cannot stop your writers or detect late arrivals.
>
> - Pause ingestion before the view starts receiving rows and keep it paused through verification. The `--ingestion-paused` flag is your assertion that you did.
> - Run one coordinator per target, with a stable source and an empty destination reserved for the job.

## Run a bounded backfill

Take a managed view such as this one.

```sql
CREATE MATERIALIZED VIEW counts TO totals AS
SELECT id, count() AS n FROM events GROUP BY id
```

Use an unsigned grouping key and matching destination columns. The scaffold batches on that same key, so each group belongs to exactly one batch.

```sh
npx clickbox backfill create totals --view counts --from 1 --to 4 --batch-size 2
npx clickbox backfill plan totals
npx clickbox backfill run totals --ingestion-paused --batches 1
npx clickbox backfill status totals
npx clickbox backfill resume totals --ingestion-paused
```

`create` writes three files to `backfills/totals/`. Review all of them before you run the job. `run --batches 1` processes one batch and stops, `status` shows saved progress and `resume` continues from the next unacknowledged batch.

## Backfill calendar partitions

For a managed source partitioned by `toYYYYMM(day)` and a view grouped by that same `Date` column, plan a six-month job with two workers.

```sh
npx clickbox backfill create daily_counts --view daily_counts_mv \
  --from 2025-01-01 --to 2025-07-01 --strategy partition --concurrency 2
npx clickbox backfill plan daily_counts
npx clickbox backfill run daily_counts --ingestion-paused
npx clickbox backfill status daily_counts --json
```

The generated `backfill.json` uses version 2. Keep the generated migration prerequisite when adapting it.

```json
{
  "version": 2,
  "source": "events",
  "destination": "daily_counts",
  "requires": "20261218120000_create_daily_counts",
  "range": {
    "column": "day",
    "type": "Date",
    "from": "2025-01-01",
    "to": "2025-07-01"
  },
  "strategy": "partition",
  "concurrency": 2
}
```

```sql
INSERT INTO daily_counts (day, n)
SELECT day, count() AS n FROM events
WHERE day >= {from:Date} AND day < {to:Date}
GROUP BY day
```

Every interval includes its lower bound and excludes its upper bound. The planner clips the first and last partitions to your range. Empty months still get a batch and a verification check. The maximum is 10,000 batches.

| Range type | Partition keys on the range column | Fixed range batching |
| --- | --- | --- |
| `Date` | Column itself, `toDate`, `toYYYYMMDD`, `toYYYYMM` | Days or calendar months |
| `DateTime` | `toDate`, `toYYYYMMDD`, `toYYYYMM` on `DateTime('UTC')` | UTC hours or days |
| `UInt64` | Use range batching | Integer widths over unsigned columns |

For fixed windows use `--strategy range --batch-size 7 --unit day`, or set `"strategy": "range"` and `"batchSize": {"unit":"day","count":7}`. Month windows end on the first day of the next selected month. An integer range uses a numeric `batchSize`. Use nonnegative safe integers and the same UInt64 placeholders as the copy example below.

Use `YYYY-MM-DD` for dates. For timestamps supply whole seconds and an offset, such as `2025-01-01T01:00:00+01:00`. Clickbox normalizes the instant to UTC and binds epoch seconds in both SQL files.

```sql
WHERE ts >= toDateTime({from:UInt32}, 'UTC')
  AND ts < toDateTime({to:UInt32}, 'UTC')
```

Partition plans estimate source rows and compressed and uncompressed bytes from active parts in `system.parts`. A clipped partition contributes its **whole** volume. These estimates describe storage and may differ from actual query reads, memory use and destination size. Missing or inaccessible metadata can leave estimates unavailable. Planning never scans historical application rows.

### Concurrency and progress

Version 2 defaults to one worker. Set `concurrency` from 1 to 8. Parallel jobs must directly copy matching columns including the range key, or group by that key and write its count. Use a Memory or MergeTree destination without downstream dependencies. Keep custom transformations serial. Clickbox checks the actual INSERT and schema.

Use `--concurrency 1` on run or resume to reduce the configured ceiling without editing the job. Each worker can run a query using several ClickHouse threads. Set account quotas, `max_threads` and `max_memory_usage` for the combined workload. Serialize coordinators and migrations externally. There is no distributed lock.

`--batches N` limits new writes across all workers. A pause stops new dispatches and lets active workers finish. Wait for the coordinator to exit before resuming or resolving. Keep ingestion paused even while the job is idle.

`status` lists zero-based batch numbers, bounds, phases and attempt IDs. Version 2 counts verified batches, including out-of-order completions. JSON includes per-phase counts, estimates and recorded worker time when available. Worker time sums concurrent work and excludes idle pauses. ETA uses completed durations and partition rows when available, falling back to batch counts. It is approximate and appears only while work is visible and there is timing evidence.

### Verification and recovery

Version 2 executes `verify.sql` for **each batch** and again for **the full range**. Write a read-only SELECT with both typed parameters returning one row with `ok` equal to true or 1. The generated query compares both directions with `EXCEPT ALL` to catch missing, extra and duplicate results. The fixed expected IDs in the legacy example below are only appropriate for its full-range check.

If verification fails, inspect and correct the data, then resume. Clickbox checks acknowledged batches before dispatching more inserts. A migration prerequisite stays blocked until full-range verification succeeds.

If several INSERT responses were lost, inspect the attempts and resolve each uncertain batch individually. Omit `--batch` only when one is uncertain.

```sh
npx clickbox backfill resolve daily_counts --batch 3
npx clickbox backfill resolve daily_counts --batch 4
npx clickbox backfill resume daily_counts --ingestion-paused
```

Resolution only acknowledges a proven INSERT. Resume still verifies it. Missing evidence blocks the job.

## Write a legacy integer job by hand

For a copy that is not a managed view, write the three files yourself.

`backfill.json` describes the range. Use non-negative safe integers and at most 10,000 batches. The optional `requires` names a migration directory that must be applied first.

```json
{"source":"events","destination":"copies","from":1,"to":4,"batchSize":2,"requires":"20261218120000_create_copies"}
```

`backfill.sql` holds one bounded statement. Clickbox runs it once per batch with the batch's range.

```sql
INSERT INTO copies SELECT id FROM events
WHERE id >= {from:UInt64} AND id < {to:UInt64}
```

`verify.sql` returns one row whose `ok` column is true or 1 for the entire range. This example assumes exactly one source row per ID from 1 through 3. Write a query that checks your actual business invariant.

```sql
SELECT arraySort(groupArray(id)) = [1,2,3] AS ok FROM copies
WHERE id >= {from:UInt64} AND id < {to:UInt64}
```

## Pause, resume and failures

`npx clickbox backfill pause totals` requests a stop between batches. An idle job also honours the request until you explicitly resume it.

`resume` skips acknowledged batches and retries a failed verification without reinserting. A batch whose response was lost stays uncertain and blocks the job, because repeating an insert could duplicate rows. Changed job inputs, changed table identities and ambiguous writes also block replay. Never delete progress to force a retry.

`status` reports `running` when the current batch is visible in `system.processes`. Visibility is replica-local. If a worker stops or loses a response, confirm it has exited before resolving the batch. Keep ingestion paused.

```sh
npx clickbox backfill resolve totals
npx clickbox backfill resume totals --ingestion-paused
```

`resolve` checks the attempt ID, database and destination in `system.query_log` and acknowledges a single matching `QueryFinish` without sending the INSERT again. It requires the original job and table fingerprints. Wait for logs to flush and use the replica that ran the query. Missing, inaccessible or conflicting evidence leaves the batch blocked. A missing query ID cannot prove the batch never ran.

If ClickHouse rejects a batch because the account lacks a grant on the destination, Clickbox records the batch as failed and names the missing grant. Grant it and run the backfill again to retry that batch.

Each batch is one statement. The CLI waits up to an hour without a response and keeps the connection active with progress headers, so a slow batch is not cut off. See [long-running statements](migrations.md#long-running-statements) to change the timeout.

## Gate a migration on a backfill

To make a later migration wait for the job, put this in `requires.json` beside its `migration.sql`.

```json
{"backfill":"totals"}
```

`migrate apply` runs the eligible migrations, then stops with a non-zero exit until the job verifies. Run `apply` again after verification. For example, add a replacement column, backfill and verify it, then let the migration that drops the old column through.

## Recover after a schema change

The plan checks the schema each gate expects. A new, unused source column usually leaves a job valid. Wildcards, quoted identifiers and positional destination writes need more conservative checks. Keep ingestion paused and review the changed table and the verification SQL before you proceed.

If `status` reports `needs verification`, the original batches were fully acknowledged and verified. Run the verification query alone against the new schema, then apply again.

```sh
npx clickbox backfill reverify totals --ingestion-paused
npx clickbox migrate apply
```

`reverify` cannot authorize an uncertain batch, a different range, changed job SQL or a recreated table. If the schema changes before the first successful verification, restore the original schema before resuming. For uncertain writes, investigate the existing data before you plan a new job.

## Limits

Existing unversioned integer jobs retain one worker, their original journal and whole-range verification. Finish them with their original files. Do not convert a partially completed job or reuse its destination for another job.

Continuous ingestion, automatic cutovers, arbitrary physical partition IDs, Date32, DateTime64 and local-time calendar boundaries are outside this workflow.
