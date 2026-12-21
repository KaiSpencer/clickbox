# Managed backfills

[Project spec](project-spec.md) · [Migrations](migrations.md)

## Run a bounded backfill

Deployment and backfills are separate operations. Use one worker, a stable source and an empty destination reserved for the job. Pause ingestion before the view starts receiving rows and keep it paused through verification. The flag is your assertion. ClickBox cannot stop writers or detect late arrivals.

For a managed view such as `CREATE MATERIALIZED VIEW counts TO totals AS SELECT id, count() AS n FROM events GROUP BY id`, use an unsigned grouping key and matching destination columns. The scaffold uses that same key for batching so each group belongs to one window.

```sh
npx clickbox backfill create totals --view counts --from 1 --to 4 --batch-size 2
npx clickbox backfill plan totals
npx clickbox backfill run totals --ingestion-paused --batches 1
npx clickbox backfill status totals
npx clickbox backfill resume totals --ingestion-paused
```

Review all three files in `backfills/totals/`. For a hand-written copy job, use a descriptor like this in `backfill.json`.

```json
{"source":"events","destination":"copies","from":1,"to":4,"batchSize":2,"requires":"20261218120000_create_copies"}
```

The optional `requires` names a migration directory. Use nonnegative safe integers and at most 10,000 batches. In `backfill.sql` use one bounded statement.

```sql
INSERT INTO copies SELECT id FROM events
WHERE id >= {from:UInt64} AND id < {to:UInt64}
```

In `verify.sql`, return one row with `ok` equal to true or 1 for the entire range. This example assumes exactly one source row per ID from 1 through 3. Choose a verification query that checks the actual business invariant.

```sql
SELECT arraySort(groupArray(id)) = [1,2,3] AS ok FROM copies
WHERE id >= {from:UInt64} AND id < {to:UInt64}
```

Each batch is one statement. The CLI waits up to an hour without a response and keeps the connection active with progress headers, so a slow batch is not cut off at the client's usual 30 seconds. Override this with `?request_timeout=<ms>` in `CLICKBOX_URL`. See [long-running statements](migrations.md#long-running-statements). A batch whose response is lost stays uncertain and blocks the job. A batch that ClickHouse rejects because the account lacks a grant on the destination wrote nothing. ClickBox records it as failed and names the missing grant. Grant it and run the backfill again to retry that batch.

`npx clickbox backfill pause totals` requests a stop between batches. An idle job also honors the request until you explicitly resume it. Resume skips acknowledged batches and retries failed verification without reinserting. Changed job inputs, table identities or ambiguous writes block replay. Inspect those manually. Never delete progress to force a retry.

To gate a later migration, put `{"backfill":"totals"}` in `requires.json` beside its `migration.sql`. Apply runs the eligible prefix and stops with a nonzero exit until the job verifies. Rerun apply after verification. No deployment runs a job automatically.

## Recover after a schema change

The plan checks the schema expected at each gate. A new unused source column usually leaves a job valid. Wildcards, quoted identifiers and positional destination writes require more conservative checks. Keep ingestion paused and review the changed table and verification SQL before proceeding.

If status reports `needs verification`, the original batches were fully acknowledged and verified. Run `npx clickbox backfill reverify totals --ingestion-paused` to execute only the verification query against the new schema, then rerun `npx clickbox migrate apply`. This command cannot authorize an uncertain batch, a different range, changed job SQL or a recreated table. If the schema changes before the first successful verification, restore the original schema before resuming. For uncertain writes, investigate the existing data before planning a new job.

## Roadmap

The sections below describe the broader design. The CLI currently supports the bounded workflow above. Typed partition jobs, estimates, parallel workers, automatic cutovers and ongoing ingestion remain future work.

## What developers should be able to do

Suppose a team adds `analytics.daily_events_mv` to aggregate incoming rows from `ingestion.events` into `analytics.daily_events`. They want to deploy the view today and process six months of history overnight. They should be able to review the SQL, estimate the work, run it independently of deployment, interrupt it and verify the result.

Changing an existing view raises a different question. The destination may already contain aggregates computed under the old definition. Appending the new results could double-count those rows. Show the old and new transformations and let the developer decide whether to keep historical results, rebuild a range or populate a new destination.

## Job layout and prerequisites

Each job lives in its own directory alongside the migration tree.

```text
db/
  migrations/
    20261218120000_add_daily_stats/
      migration.sql
  backfills/
    rebuild_daily_stats/
      backfill.sql
      verify.sql
      backfill.ts
```

Keep execution and verification queries in native ClickHouse SQL. An optional typed `backfill.ts` describes execution settings and prerequisites. This example illustrates the planned API for partitioned jobs.

```ts
export default defineBackfill({
  requires: "20261218120000_add_daily_stats",
  strategy: "partition",
  concurrency: 2,
})
```

Check `requires` against the project's journal on the selected target before running. If the migration is missing or incomplete, show the prerequisite and block the job. Applying the migration never starts the job. Standalone corrections can omit `requires`.

## Deployment dependencies

A job can require a migration, and a later migration can require verified completion of that job. For example, add a replacement column, backfill and verify it, then allow the migration that removes the old column.

- Validate references and reject dependency cycles before dispatch, including cycles through implicit migration ordering. Include migration prerequisites in the immutable migration digest.
- Show the stopping point in `npx clickbox migrate plan`. Apply the eligible prefix, stop before the blocked migration and return a nonzero status with the job, progress and next action. Never start the job implicitly.
- Check verified completion for the same project, target, job revision and required coverage. A run over a smaller range or an older definition cannot unlock the migration. Recheck immediately before dispatch. After verification, rerun `npx clickbox migrate apply` to continue.
- Warn when a pending change could invalidate an incomplete job even without an explicit dependency. Keep inferred risks visible separately from declared requirements.
- On a fresh installation, allow a verified empty range to satisfy a prerequisite with recorded evidence. Missing history alone never proves the range is empty.

## Materialized views and live ingestion

For a changed transformation, offer supported options to preserve existing results, rebuild history, run a new version alongside the old one or write custom SQL. Explain why a strategy is unavailable when its prerequisites cannot be met.

Start with paused ingestion or a demonstrably isolated range. Later support continuous ingestion with a verified cutoff, isolated destinations and custom strategies. For an isolated destination, account for writes during the rebuild before switching readers. Never infer a safe cutoff from event time alone.

## Delivery milestones

| Milestone | Included | Deferred |
| --- | --- | --- |
| 1. Detect and explain | During migration planning, identify new or changed incremental views, show source, view and destination where known, and explain the historical impact. Include the finding in JSON output. | SQL generation, scanning historical data and executing jobs |
| 2. Plan and review | Propose native ClickHouse SQL for supported transformations. Show the intended range, destination, ingestion assumptions and verification queries. Explain unsupported cases. | Automatic execution and arbitrary transformation rewrites |
| 3. Run bounded jobs | Explicitly run reviewed work over a fixed range in batches. Start with one worker, durable progress, status, pause between batches and guarded resume. Verify completed work. | Unattended recovery from ambiguous writes and parallel execution |
| 4. Operate at scale | Add partition-aware planning, estimates, configurable concurrency and tested strategies for ongoing ingestion. | A universal guarantee of gap-free, exactly-once processing |

**First milestone acceptance test.** Adding a view to an existing source produces a finding that names the affected objects and explains which history may be missing. Changing its aggregation warns about existing results. An unresolved dependency is reported as unknown. Planning issues no writes or historical scans. Applying the generated schema migration starts no backfill.

## Execution boundaries

- `npx clickbox migrate apply` executes hand-written migration SQL as authored. It never scans the backfill directory for statements to execute.
- Keep schema deployment and backfill completion independently visible. A successful migration does not establish that historical data is complete. Editor analysis and local schema replay never launch operational jobs.
- Require an explicit run. Proposed commands are `npx clickbox backfill plan`, `run`, `status`, `pause` and `resume` under the same command group. Command names and storage formats remain open.
- Record progress per project, job and batch. Bind it to the target, reviewed SQL, source and destination definitions, and selected range. Refuse to resume against changed inputs without review.
- Skip confirmed completed batches. If a write may have landed before an interruption, stop for reconciliation. A checkpoint alone cannot make an additive insert safe to repeat.
- Require a credible boundary between historical and live writes before running. A timestamp cutoff alone may miss or duplicate late arrivals. Start with controlled ingestion or a demonstrably isolated range. Block execution when the boundary cannot be established.
- Verify the intended result. For daily counts, compare source counts with destination totals by day over the same closed range. Test multiple insert batches, interruptions, late arrivals and changed view definitions.

## Decisions still open

How should a project prove which rows belong to the backfill while ingestion continues? What evidence should allow an uncertain batch to resume? Resolve these before shipping the corresponding execution features.
