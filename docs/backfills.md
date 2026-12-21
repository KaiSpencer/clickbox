# Backfills

A new materialized view only processes rows inserted after it exists. A backfill populates its destination with historical rows in bounded batches that you can pause, resume and verify. A later [migration](migrations.md) can require a verified backfill before it runs.

Deployment and backfills are separate operations. Applying a migration never starts a backfill, and nothing runs a job until you ask.

> [!WARNING]
> Clickbox cannot stop your writers or detect late arrivals.
>
> - Pause ingestion before the view starts receiving rows and keep it paused through verification. The `--ingestion-paused` flag is your assertion that you did.
> - Use one worker, a stable source and an empty destination reserved for the job.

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

## Write a job by hand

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

Backfills currently cover a fixed integer range with one worker and paused ingestion. Partition-aware planning, estimates, parallel workers, automatic cutovers and backfilling while ingestion continues are not available yet.
