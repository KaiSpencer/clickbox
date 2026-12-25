# Backfill design and roadmap

[Project spec](project-spec.md) · [Migration design](migration-design.md) · [User guide](../backfills.md)

These notes describe the broader design. The CLI currently supports the bounded workflow in the [backfill guide](../backfills.md). Version 2 supports bounded calendar partitions, source estimates, independent workers and per-batch checks. Automatic cutovers and ongoing ingestion remain future work.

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
      backfill.json
```

Keep execution and verification queries in native ClickHouse SQL. JSON describes execution settings and prerequisites. Unversioned jobs retain the original integer planner and journal replay. Version 2 uses the reviewed range and source partition expression to derive a deterministic sequence of half-open intervals. Metadata estimates never decide coverage.

For disposable correctness tests, reuse the migrations backfill entry point. Load a job with `readJob`, pass a v2 definition and schema snapshot to `planDefinition`, bind each interval with `params`, and evaluate verification rows with `verified`. Keep production journals and dispatch outside the test adapter. Independently compare fixture results against a fresh rebuild.

Version 2 records insert attempts under `v2/insert/<index>` and checks under `v2/check/<index>` within the job. A matching start and acknowledgement authorizes verification. Only a successful check for every interval and the final whole-range marker can satisfy a gate. Resolve uncertain inserts individually using the executing replica's query log. Neither a successful data check nor an absent log record authorizes replay.

Check `requires` against the project's journal on the selected target before running. If the migration is missing or incomplete, show the prerequisite and block the job. Applying the migration never starts the job. Standalone corrections can omit `requires`.

## Stored values

ClickHouse stores values that it computed when a row was written or a part was merged, such as `toDate(ts)` in a partition key, a sorting key, a skip index or a projection. If the time zone changes later, those days are old. A batch and its check would then agree on a wrong result, because both read through them. The rule is that nothing stored earlier may decide which rows count, or which day they have.

**Rows that ClickHouse skips.** `checkFindsAll` counts the rows of the whole job with and without `WHERE`, before the first batch and right before the final check. This needs no list of features: whatever skips rows makes the count with `WHERE` smaller. That includes the files of a dropped index that a new one with the same name reads. It only accepts a query in which the name of the range column can mean nothing else (`unclear`), and refuses every `WITH` that names a query, because it can replace the source, and every `APPLY`, because its prefix can form the name. A second filter is refused as well: `PREWHERE k >= …` can skip an old partition that the wider range still finds, so the comparison would pass. An alias wins over a column in most cases, but that depends on settings and scopes, and a wrong guess would compare the wrong rows. An unclear job that has already started stops before its next batch. It runs for every type of range, because a source can also turn an integer into a day. Skip indexes therefore stay on, and batches stay fast. The order at the end matters: compare the counts, then run the final check. As long as the time zone stays, merges only repair stored days, so rows that the comparison finds are found by the final check too. That check then finds every row that an earlier batch missed. A comparison that did not finish proves nothing, so the job stops and never becomes `verified`. It only reads, so it leaves no attempt in the journal and can always run again, whatever stopped it.

**Migrations during a run.** A column that was dropped and added again leaves the same definition and other values, so no digest shows it. `checkMigrationsAfterRun` reads the migration journal last, just before `verified`, and stops the job if any migration has a new attempt since the run began. It doesn't ask which tables the migration is about, or how they look now. Every attempt to decide that left a way through: between a `DROP` and its `ADD` the tables differ for a moment, another checkout can have other files, and a new view can write to the destination without naming it as its target. An unfinished migration without a new attempt doesn't count, because a rebuild or a gated migration can wait for this job. A stop costs one `resume`, which repeats only the checks. A journal that can't be read, or is gone, stops the job too. A migration that began before the run and continues after this last read counts as a later change.

**A schema change before the first `verified`.** If every batch has a passed check and only the schema part of the digest differs, `reduceBatches` returns `needs verification`. No batch can run then, so only the check of the whole range is missing. `checkFirstReverify` compares the view, the destination and the used source columns with `checked`, because the journal has only a digest of the old schema. It records `reverified/<new digest>` and never `verified`, which would claim a check against a schema that was not there. So the job is `paused` if the first schema returns, and `resume` runs that check.

**Days that follow the server.** With `toDate(ts)` of a `DateTime` without a time zone, a new time zone moves the edges of the batches, so a day can lose rows between two of them. The job reads the zone of the column before it compares its rows. It compares it before each batch, after each insert, and before and after the final check. Just before the start of its first insert it records the zone as `v2/zone/<zone>`, with the attempt ID of that insert. The row counts exactly as long as the insert does: a rejected insert, or a crash before its start, ties the job to nothing, so it can run again in another zone. An insert with an unknown outcome counts. If two inserts count and their zones differ, or if none has a zone, the job is blocked. A read of the journal without the table, as in `unfinished`, knows such a job by this row. With a time zone in the column or the key, the days can't move and nothing is recorded.

**Work on each partition alone.** ClickHouse can run `FINAL`, `DISTINCT` and window functions for each partition, which assumes that all rows of a key or a day lie in one. After a new time zone they can lie in two, so `FINAL` keeps two versions of a row, `DISTINCT` writes a day twice and a window sees only some of its rows. No row is skipped, so the comparison passes, and the check of the job agrees. The setting `final` adds `FINAL` to every query, so jobs turn it off, and stop first if it is on for the connection. The settings behind this are `enable_automatic_decision_for_merging_across_partitions_for_final`, `do_not_merge_across_partitions_select_final`, `defer_partition_pruning_after_final` and `use_skip_indexes_if_final_exact_mode` for `FINAL`, and from 26.8 on `allow_distinct_partitions_independently` and `allow_window_partitions_independently`. Clickbox refuses these clauses instead of setting them: every version can add another setting, and a name that a server doesn't know makes the request for all safe settings fail. `GROUP BY` gives the right result, also inside aggregates such as `count(DISTINCT x)`.

**Answers and values that ClickHouse kept.** These settings are off for every query of a job, in `safeSettings`, together with those that limit or filter a result:

| Setting | Why |
| --- | --- |
| `final` | It reads only the newest version of a row, and after a new time zone sometimes several. |
| `ignore_cold_parts_seconds` | Leaves out new parts in ClickHouse Cloud. |
| `parallel_replicas_count` | An internal setting. With parallel replicas on, a query then returns only one share of the rows. |
| `optimize_using_constraints` | ClickHouse doesn't check old rows when a constraint is added, and then leaves out those that break it. |
| `empty_result_for_aggregation_by_empty_set` | A count of no rows gives no row instead of 0, so a job can't read its pause requests or compare an empty range. |
| `use_query_condition_cache` | The cache remembers which rows of a part match a filter, also after their values changed. |
| `optimize_use_projections` | A projection can answer a query with days that it stored. |
| `optimize_use_implicit_projections` | The same for the values of the partition key. The first setting turns these off too, so this one is a precaution. |
| `optimize_aggregation_in_order` | Grouping in the order of `(toDate(ts), id)` puts rows on a wrong day if the order comes from old days. |
| `allow_aggregate_partitions_independently` | It assumes that one day lies in one partition. No wrong result is known. |

This part is a list, so look at it for every new ClickHouse version: search `system.settings_changes` for new optimizations that use stored keys, projections or statistics to replace or group values.

**The settings of 26.12, checked once.** All of its settings were read for those that change which rows a plain `SELECT` returns. The ones above and the limits, filters and masks in `safeSettings` are the result. Left out on purpose:

- `apply_mutations_on_fly` decides whether rows of an unfinished `DELETE` still count. On one server, both answers are the same for a batch and its check. Several servers can differ, so a job there waits until no mutation is unfinished. See [Replicated tables](#replicated-tables).
- `filter`, `select` and `page` rewrite only queries that return rows to the client. A job then stops with an error, because its checks can't be read. 26.3 doesn't know them, so they can't be set there.
- Settings that skip parts or granules, such as `use_statistics_for_part_pruning`, are covered by the comparison.
- Settings for `Distributed` tables, data lakes and files.

**Settings that only change values** are not covered, for example `aggregate_functions_null_for_empty`, `session_timezone` or `use_columns_cache`. A batch and its check use the same ones.

The versions differ, so test each one:

| After a change | 26.3 | 26.8 | 26.12 |
| --- | --- | --- | --- |
| Time zone: the condition cache for `toDate(ts)` on a table sorted by `ts` that was attached again | Old answer | Correct | Correct |
| Another default for an added column: the condition cache for that column | Correct | Old answer | Old answer |
| Time zone: rows skipped for `toDate(ts)` by a partition key `toYYYYMM(ts)` or `toYYYYMMDD(ts)` | No | No | Yes, since 26.9 |
| Time zone: rows skipped for `toDate(ts)` by a `set` index on `toDate(ts)` | Yes | Yes | No, since 26.9 |

The condition cache gave correct answers in all three versions for a filter on `ts` itself after a new time zone, and after an `UPDATE`, a new type, another `ALIAS`, a replaced SQL function or a reloaded dictionary. On 26.3 it also kept the answer for `toDate(toDateTime(id))` when the next session had another `session_timezone`. The `WHERE` of a job can't have such an expression.

**Rebuilds** use the same settings. They also turn skip indexes off, because they read every row anyway: a batch and its check would otherwise both miss rows that an index hides. The final check of a rebuild compares both tables without a filter, so it finds rows that any batch missed.

**Not covered:** a time zone that changes and changes back within one insert, or between the comparison and the final check.

## Filters

A view filters with the settings of whoever inserts, and a job with its own. So `kinds` in `filter.ts` lists only comparisons whose result no setting changes. `backfill-where.e2e.test.ts` generates its filters from this list, and compares each with a real view. Before you add a type, an operator or a kind of value, run its filters with every setting changed on all supported versions.

- `transform_null_in` changes `IN` and `NOT IN` for `Nullable` columns, so they are refused.
- `date_time_overflow_behavior` and the settings for enum labels change what values outside a type do, so these are refused too.
- `input_format_tsv_enum_as_number` makes 26.3 and 26.8 read `e = '1'` as the label with the number 1. The filter then finds other rows without an error, so labels that are whole numbers are refused. Other labels fail with an error.
- The parser returns numbers as JSON, which rounds those above 2^53. Two filters that differ would look the same.
- `BETWEEN` gives the same tree as two comparisons, so it is written as two.

A filter is in three files and in the stored definition of the view. `checkFilter` writes `backfill.sql` and `verify.sql` again from `backfill.json` and compares them as syntax trees. **A change to what `render` writes for such a job would refuse every job that an earlier version created. It needs a new `version` in `backfill.json`, and the old code for the old one.** For the same reason a handwritten job can't have a `filter`: nothing could tell whether its files agree.

The files say nothing about the types of the source, and someone can change the source and `checked` together. So `create` and every run call `checkFilterColumns` with the current source table.

`checkFindsAll` counts with the range and the filter together, because a skip index or a partition key can also skip rows for a column of the filter.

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

## Replicated tables

Any server of a project with replicated tables can answer any query. A server that lags copies fewer rows without an error, and its own check passes. This was tried on 26.3, 26.8 and 26.12, for missing rows and for an unfinished `DELETE`. `backfill/servers.ts` has what a job does about that, and `complete` in `cluster.ts` has the proof, which seeds use too. [Migration design](migration-design.md) explains how it reads Keeper.

- **The evidence must be newer than what it proves.** `complete` needs a row of the history that the answering server shows in Keeper. For the source, the run writes one itself (`<job>.ready`) after ingestion was paused. A row of an earlier run would say nothing about rows that came since. For the destination and the tables behind its views, it is the `succeeded` row of the batch. The final check has a `.ready` row of its own, because several workers can finish in another order than they wrote. These rows are outside `<job>/`, so they never change the state of a job.
- **The wait comes before the attempt.** If a replica stays behind, no batch is open and `resume` goes on.
- **Mutations and definitions** are compared in the same way: the last mutation and the version of each table, read with the same evidence, and then the numbers that each replica has reached. Both only grow. A killed mutation is gone from Keeper and can't be found.
- **Views on the destination** write only once, on the server that ran the batch. So the tables that they join must be complete there too, or their rows are missing for good. Only views of applied migrations count: a pending one can drop a view that still writes, or add one that does not exist.
- **Queued entries** of every type count, except mutations and plain merges. A `DROP PARTITION` or an `OPTIMIZE … DEDUPLICATE` that waits in a queue changes the rows as much as a missing part. So the rule names what keeps the rows, and anything else in the text of an entry makes it count. The text is the same on 26.3 and 26.12.
- **A batch has no quorum**, and is sent with `everyRow`, like a seed. If all replicas can't confirm its `succeeded` row, the job stops: no second row, no wait, no new attempt. Batches that other workers have already started still finish. The outcome then needs `resolve` on the server that ran it.
- **Two runs at once** are safe for the same reason as on one server. All replicas confirm the `started` row before the run reads the rows of others, so at least one of two runs sees the other.
- **`reverify` waits like a run**, before anything is read and before the final check. Its `.ready` rows change nothing about the state of the job, so a wait that ends leaves no result.
- **Workers take turns to wait**, so that only one of them asks Keeper at a time. If one gives up, the others stop too, instead of waiting for the same replica.
- **`enable_parallel_replicas = 0`**, because a query would otherwise read from several servers.

## Execution boundaries

- `npx clickbox migrate apply` executes hand-written migration SQL as authored. It never scans the backfill directory for statements to execute.
- Keep schema deployment and backfill completion independently visible. A successful migration does not establish that historical data is complete. Editor analysis and local schema replay never launch operational jobs.
- Require an explicit run. Only `clickbox backfill run` and `resume` write rows. `reverify` repeats the checks.
- Record progress per project, job and batch. Bind it to the target, reviewed SQL, source and destination definitions, and selected range. Refuse to resume against changed inputs without review.
- Skip confirmed completed batches. If a write may have landed before an interruption, stop for reconciliation. A checkpoint alone cannot make an additive insert safe to repeat.
- Require a credible boundary between historical and live writes before running. A timestamp cutoff alone may miss or duplicate late arrivals. Start with controlled ingestion or a demonstrably isolated range. Block execution when the boundary cannot be established.
- Verify the intended result. For daily counts, compare source counts with destination totals by day over the same closed range. Test multiple insert batches, interruptions, late arrivals and changed view definitions.

## Decisions still open

How should a project prove which rows belong to the backfill while ingestion continues? How should a replacement destination catch up before a cutover? Resolve these before shipping continuous ingestion.
