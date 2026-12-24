# Rebuild a table

ClickHouse cannot change the sorting key, primary key or partition key of a table that exists. A rebuild creates a second table with the new keys, copies the rows, and swaps the two names.

**Writes to the table stay paused from the start of the copy until the swap.** On a large table that can take hours. Reads work all the time.

> [!WARNING]
> - A rebuild works for plain `MergeTree` tables on one server, in an `Atomic` database. It is not tested on ClickHouse Cloud, and Clickbox refuses the swap there.
> - Clickbox cannot stop your writers. It looks for rows that were written during the pause and reports them, but **finding none is not proof** that nobody wrote. Make sure that writes are paused.
> - The table needs about as much free disk space again, until you drop the old one.
> - Once `migrate apply` has created the new table, later migrations wait until the rebuild is done. No command cancels it. You can stop the copy, resume writes and start again on another day.

Try it on a copy of your data first.

## Before you start

**Estimate the time.** Clickbox reads and writes every row once, then reads both tables twice to compare them. Measure one partition, while writes continue:

```sql
CREATE TABLE events_timing AS events
ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY (tenant, id);

INSERT INTO events_timing SELECT * FROM events WHERE _partition_id = '202612';
SELECT sum(cityHash64(*)) FROM events_timing;
SELECT sum(cityHash64(*)) FROM events WHERE _partition_id = '202612';

DROP TABLE events_timing;
```

Take the time of the `INSERT` plus twice the time of both `SELECT` statements, and multiply it by the number of partitions of that size. Leave room for the merges and queries that run at the same time.

**Check the disk space.** `rebuild create`, `migrate plan` and `rebuild run` print the size of the table and the free space. They stop if the free space is less than 1.2 times the size of the table.

**Check who writes.** That includes scheduled jobs, `Kafka` or `Buffer` tables, and materialized views that write to the table. `rebuild create` lists the views that Clickbox manages.

**Check the grants** of the account that deploys:

| On | Grant |
| --- | --- |
| `events` and `events_new` | `SELECT`, `INSERT`, `CREATE TABLE`, `DROP TABLE`, `SHOW ROW POLICIES` |
| `events_old_<timestamp>` | `INSERT`, `CREATE TABLE` |
| `clickbox.backfills`, or `<journal>_backfills` if you [chose another journal](configuration.md#project-configuration) | `SELECT`, `INSERT`, `CREATE TABLE` |
| `system.*` | `SELECT` |

Grant them on the whole database if you can, because the name of the old table is new each time.

## 1. Create the migration

Change the keys in `schema/events.sql`:

```sql schema/events.sql
CREATE TABLE events (
  id UInt64,
  tenant UInt32,
  day Date,
  name String CODEC(ZSTD(3))
) ENGINE = MergeTree
PARTITION BY toYYYYMM(day)
ORDER BY (tenant, id);
```

Then let Clickbox write the migration:

```sh
npx clickbox rebuild create events
```

```sql
CREATE TABLE events_new (…) ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY (tenant, id);
INSERT INTO events_new (id, tenant, day, name) SELECT id, tenant, day, name FROM events;
EXCHANGE TABLES events AND events_new;
RENAME TABLE events_new TO events_old_20261223150000;
```

The new table keeps everything else: codecs, comments, defaults, constraints, settings, indexes and projections. Clickbox replays the migration offline and writes it only if the result is exactly what `schema/` defines.

If `CLICKBOX_URL` is set, `create` also looks in that database for things that would stop the rebuild later, such as missing grants, row policies, an unfinished backfill, or a dictionary that reads the table. It changes nothing there. If the server cannot be reached, it still writes the migration and says that nothing was checked.

Review the file and commit it with the change to `schema/`. Do not add statements to it.

### The check before the pause

`create` and the `migrate apply` that waits for the copy also read the rows of the table, and look for values that the new table would refuse: in the new types, keys, constraints, indexes and projections. For example, you learn that `toDate(day)` fails for some rows while writes still continue. The check writes nothing, and you can stop it at any time. `migrate plan` and `rebuild run` do not repeat it.

It reads the table twice. On a test table with 8 million rows it took about 3 seconds each time, and the copy took 19. Expect more if the new keys or projections are costly to compute.

**The check finds most problems, not all of them.** A copy can still stop after you have paused writes. `events` then keeps all its rows and stays in use, and you can resume writes. Then run `rebuild status events`, which says how to go on. To clean up and start again, correct the cause, run `rebuild restart events`, and go back to step 3. See [if it stops](#if-it-stops).

These can stop a copy without a warning from the check:

- a row that does not fit and arrives after the check
- a time limit, such as `max_execution_time`, `max_estimated_execution_time` or `min_execution_speed`, because the copy takes longer than the check
- a memory limit, such as `max_memory_usage` or `max_memory_usage_for_user`, or a server that runs out of memory
- a full disk, also because of `min_free_disk_ratio_to_perform_insert` or `max_temporary_data_on_disk_size_for_query`
- a [quota](https://clickhouse.com/docs/concepts/features/configuration/server-config/quotas), or a limit on queries at the same time, such as `max_concurrent_queries_for_user`
- too many parts, or a lost connection

Clickbox cannot know in advance how many bytes or columns the copy needs. So `create`, `plan`, `apply` and the start of the copy refuse if one of these settings is above 0, however high it is: `max_bytes_to_read`, `max_bytes_to_read_leaf`, `max_columns_to_read`, `max_temporary_columns` and `max_temporary_non_const_columns`. Remove the limit for this account during the rebuild, or use another account.

## 2. Create the new table

```sh
npx clickbox migrate plan
npx clickbox migrate apply
```

If `events` holds rows, `apply` [checks them](#the-check-before-the-pause), creates an empty `events_new` and stops there with exit code 1. That is expected:

```text
1 statements applied. events holds 12,400,000 rows (1.9 GiB, 80.0 GiB free). Pause writes, then run clickbox rebuild run events --ingestion-paused. Keep writes to events paused until clickbox migrate apply has swapped the tables.
```

Writes can continue until you start the copy. If Clickbox finds something that would stop the copy now, such as a running mutation, the message says so. It can [miss problems](#the-check-before-the-pause).

If `events` is empty, as in CI or a new environment, there is nothing to copy. `plan` then prints a token for the swap, and `migrate apply --confirm <token>` runs the whole migration. You are done.

## 3. Copy the rows

Pause all writes and wait for running inserts to end. This includes asynchronous inserts. ClickHouse can queue them and write their rows later, even after it has confirmed the insert. Once your writers have stopped, write out the queue on every server that they use:

```sql
SYSTEM FLUSH ASYNC INSERT QUEUE
```

This needs the privilege of the same name. Run it without a table name, because only then does it also wait for inserts that ClickHouse is already writing. On ClickHouse 26.3 it can miss an insert that is just leaving the queue, so run it again after a few seconds.

**Rows that are still queued at the swap are lost.** They belong to the old table under its old name, so ClickHouse writes them to neither table. A sender that does not wait gets no error. `rebuild run` stops if it sees an insert in the queue. Without the `SHOW USERS` privilege it sees only those of its own account.

Then start the copy:

```sh
npx clickbox rebuild run events --ingestion-paused
```

It copies one partition at a time and compares each one. If rows are not in the partition that the key gives them now, for example because the time zone of the server changed, it uses other batches, as for a table without partitions. A table without partitions is one batch, unless it has more than 10 million rows and its sorting key starts with a `Date`, a `DateTime` or an integer of up to 64 bits. Then it is split into ranges of that column. A copy with one batch cannot be paused halfway. At the end, Clickbox compares the whole tables by their number of rows and a hash of all values.

In another terminal, `rebuild status` shows the progress, and `rebuild pause` stops the copy after the current batch:

```sh
npx clickbox rebuild status events
```

**Keep writes paused**, also when the copy is verified. Rows that arrive now would not be in the new table.

## 4. Swap the tables

```sh
npx clickbox migrate plan
npx clickbox migrate apply --confirm <token>
```

`plan` prints the token. Right before the swap, `apply` checks that both tables are still the ones that were compared and that it sees no new rows.

When `apply` says that writes are safe again, resume them. If it reports rows that are only in the old table, [add them first](#rows-that-are-only-in-the-old-table).

## 5. Drop the old table

The old rows stay in `events_old_<timestamp>`. Clickbox leaves that table out when it compares `schema/` with your migrations, so you do not need a file for it.

Keep it until all of this is true:

- `apply` finished and reported no rows that are only in the old table.
- Your application writes to the new table, and its important queries return what you expect.
- You have a backup, or you are sure that you do not need to go back. Rows that were written after the swap are only in the new table, so the old one is out of date from that moment.

Then drop it with a migration of its own:

```sh
npx clickbox migrate generate drop_events_old --drop-table events_old_20261223150000 --allow-destructive
npx clickbox migrate plan
npx clickbox migrate apply --confirm <token>
```

ClickHouse refuses to drop tables above 50 GB by default. See `max_table_size_to_drop` in its documentation.

## If it stops

`npx clickbox rebuild status events` says where the copy stands and what to do next. No command sends an insert, a swap or a rename twice when its outcome is unknown.

| What happened | What to do |
| --- | --- |
| You paused the copy, or used `--batches` | Run `rebuild resume events --ingestion-paused` after a pause, or `rebuild run` again. Keep writes paused. |
| You need to write again before the swap | Resume writes. The copy is then out of date. Later, run `rebuild restart events` and start again at step 3. |
| "was written to after the copy started" | Find the writer and pause it. Then run `rebuild restart events` and start again at step 3. |
| "Unknown outcome for batch", because the connection was lost or the command was stopped | Wait until the insert has ended, then run `rebuild resolve events`. It looks in the query log. If the insert succeeded, continue with `rebuild run`. If it failed, or if the log has no record of it, run `rebuild restart events`. The insert is not sent again, and if it still arrives, its rows cannot get into the new copy. Clickbox 0.9.0 and earlier sent inserts without that protection. For those, `restart` refuses until `resolve` finds the insert in the query log. These versions also refuse to go on after a restart with an unknown insert, so upgrade Clickbox everywhere you run it. |
| "is not the same in both tables" | Something wrote during the copy. Pause it, then run `rebuild restart events`. |
| A limit such as `max_execution_time` or `max_memory_usage` stopped a statement | Raise the limit that the error names. Then run `rebuild status events`, which says how to go on. |
| A row does not fit the new table, for example because it arrived after the check | Run `rebuild status events`, which says how to go on. If you need time to correct the row, resume writes. Then run `rebuild restart events` and start again at step 3. |
| A restart was interrupted | Run `rebuild resolve events`. It asks you to confirm that the restart is not running any more. Then run `rebuild restart events` again. |
| A backfill has started and is not verified | Finish it first. A swap waits for every backfill of the project. |
| The connection was lost during the swap or the rename | Keep writes paused and run `migrate resolve <attempt-id>` with the ID from the error. See [recovery](recovery.md#recover-from-a-lost-table-swap). |
| `apply` stopped between the swap and the rename | Keep writes paused. Run `migrate plan` and then `migrate apply --confirm <token>` again. Only the rename is left, and it needs an approval too. |

`rebuild restart` drops the unfinished copy and creates an empty `events_new`. It asks for a `--confirm` token first. `events` keeps all its rows.

Do not rename, drop or create `events_new` yourself while a rebuild is unfinished. Clickbox recognizes its copy by that table, and an insert that is still on its way could write to a table that you gave this name.

### Rows that are only in the old table

If `apply` or `migrate resolve` says that the table was written to right before the swap, keep writes paused and add the missing rows:

```sql
SET
  read_overflow_mode = 'throw',
  read_overflow_mode_leaf = 'throw',
  group_by_overflow_mode = 'throw',
  sort_overflow_mode = 'throw',
  result_overflow_mode = 'throw',
  timeout_overflow_mode = 'throw',
  timeout_overflow_mode_leaf = 'throw',
  set_overflow_mode = 'throw',
  join_overflow_mode = 'throw',
  transfer_overflow_mode = 'throw',
  distinct_overflow_mode = 'throw',
  limit = 0,
  offset = 0,
  final = 0,
  ignore_cold_parts_seconds = 0,
  parallel_replicas_count = 0,
  optimize_using_constraints = 0,
  empty_result_for_aggregation_by_empty_set = 0,
  additional_table_filters = {},
  additional_result_filter = '',
  apply_deleted_mask = 1,
  apply_patch_parts = 1,
  skip_unavailable_shards = 0,
  use_query_cache = 0,
  use_query_condition_cache = 0,
  optimize_use_projections = 0,
  optimize_use_implicit_projections = 0,
  optimize_aggregation_in_order = 0,
  allow_aggregate_partitions_independently = 0,
  force_primary_key = 0,
  force_index_by_date = 0,
  session_timezone = '';
CREATE TABLE events_late AS events;
INSERT INTO events_late (id, tenant, day, name)
SETTINGS insert_allow_materialized_columns = 1
SELECT id, tenant, day, name FROM events_old_20261223150000
EXCEPT ALL
SELECT id, tenant, day, name FROM events;
ALTER TABLE events ATTACH PARTITION ALL FROM events_late;
DROP TABLE events_late;
```

Run all of it in one session, for example in `clickhouse-client`, and stop if any statement fails. The `SET` matters: with other settings in your profile, ClickHouse could leave out late rows, bring back deleted ones, or put rows into the wrong partitions, all without an error. These are the settings that Clickbox uses for the copy.

Use the columns of the `INSERT` in your rebuild migration. They include `MATERIALIZED` columns, which `SELECT *` leaves out and ClickHouse would compute again.

Look at the rows in `events_late` before you attach them. Do not insert them into `events` directly: incremental views saw these rows when they first arrived, and an `INSERT` would run the views again and count the rows twice. `ATTACH PARTITION` does not run views.

Afterwards, run the `SELECT … EXCEPT ALL SELECT …` on its own, in the same session. When it returns nothing, no row is missing.

### What Clickbox can miss

- An insert that ends after the last check goes to the old table without a message.
- If the process ends between the rename and the check after it, nobody looks for late rows. Run `rebuild status events` before you resume writes. It looks again.
- The check for running inserts sees only the queries that your account may see.

This is why the pause is up to you.

## What a rebuild supports

It changes the sorting key, the primary key, the partition key, the sampling key and table settings. It can also change an integer column to a larger one of the same kind, such as `UInt32` to `UInt64` or `Int8` to `Int32`, up to 64 bits. A column of the old partition key cannot change.

`rebuild create` stops and says why for:

- other engines, such as `ReplacingMergeTree`, and tables with a TTL
- `Nested` columns, and stored columns of type `JSON`, `Object`, `Dynamic` or `AggregateFunction`
- a stored column whose name contains a backtick, a backslash or bytes that are not UTF-8
- a larger integer type for a column that a constraint uses, because the constraint could then refuse rows that it accepted before
- a dictionary from your migrations that reads the table. Drop it in a migration before the rebuild, and create it again in one after the swap. Queries that use it fail in between.
- a table with a key that ClickHouse [hides](drift.md#keys-and-passwords), such as in a default with `HMAC`. Write the four statements yourself with `npx clickbox migrate create`.
- any other change to the table in `schema/`. Make it in a migration of its own, before or after the rebuild.
- a new column type while a view that Clickbox manages reads the table. Drop the view in a migration before the rebuild, and create it again in one after it.

With `CLICKBOX_URL`, it also stops if it finds one of these:

- a row policy on the table, because a policy hides rows from the copy
- views, dictionaries and tables that use this one and that Clickbox does not manage. Drop them before the rebuild and create them again after it.
- a backfill or another rebuild that has started and is not verified
- a running mutation, or lightweight updates that are not merged yet
- a migration whose outcome is unknown, or a history that differs from your files
- an account with another `session_timezone` than the server
- missing grants, settings that your account may not change, too little disk space, or a database that is not `Atomic`
- a `DEFAULT` such as `now()` that older rows do not store
- rows that do not fit the new table, such as text that the new key cannot read as a date, or rows that are older than a constraint and break it. The [check before the pause](#the-check-before-the-pause) finds most of them, not all.
- a limit that stops this check, or a limit on the bytes or columns that a statement reads

Incremental views that read the table stay as they are. The copy does not run them, and after the swap they get new rows from the new table. A view with `REFRESH` that adds rows to the table is a writer: stop it with `SYSTEM STOP VIEW` when you pause writes, and start it after the swap.

`migrate revert` refuses a rebuild, because a second swap would hide the rows that were written since. To go back, change `schema/` and rebuild again.
