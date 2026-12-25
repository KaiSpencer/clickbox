# Backfills

A new materialized view only processes rows inserted after it exists. A backfill fills in the older rows. It works in batches, so you can pause it, resume it and check the result.

A backfill never starts by itself. Applying a [migration](migrations.md) doesn't run one, and nothing happens until you start the job.

> [!WARNING]
> Stop writing to the source table before the view is created, and keep writes stopped until the backfill is verified. Rows that arrive in between can be counted twice or missed.
>
> Clickbox cannot pause your writers or detect late rows. The `--ingestion-paused` flag is you confirming that you did.
>
> Run backfills as a ClickHouse user that can see every row of both tables. If a row policy hides rows of the source, the copy and the check both miss them, so the check can pass on incomplete data. Clickbox cannot detect this.

Stopping writes includes waiting for asynchronous inserts. ClickHouse can queue them and write their rows later, even after it has confirmed the insert. Once your writers have stopped, write out the queue on every server that they use:

```sql
SYSTEM FLUSH ASYNC INSERT QUEUE;
```

This needs the privilege of the same name. Run it without a table name, because only then does it also wait for inserts that ClickHouse is already writing. On ClickHouse 26.3 it can miss an insert that is just leaving the queue, so run it again after a few seconds. It reports no error if an insert fails, so check `system.asynchronous_insert_log` if that table is enabled. `system.asynchronous_inserts` lists the inserts that still wait in the queue of one server, but not those that are being written. Without the `SHOW USERS` privilege it lists only your own.

A backfill cannot read from or write to a table that a view [replaces on a schedule](migration-reference.md#views-that-replace-their-table).

## Fill a materialized view

This example counts events per day. The tables and view come from your migrations.

```sql
CREATE TABLE events (id UInt64, day Date) ENGINE = MergeTree
PARTITION BY toYYYYMM(day) ORDER BY id;

CREATE TABLE daily_counts (day Date, n UInt64) ENGINE = MergeTree ORDER BY day;

CREATE MATERIALIZED VIEW daily_counts_mv TO daily_counts AS
SELECT day, count() AS n FROM events GROUP BY day;
```

The destination must be empty and used only by this job. Run one backfill process per database at a time.

### 1. Create the job

Choose a name, the view and the dates to fill. `--from` is included and `--to` is not, so this covers January to June.

```sh
npx clickbox backfill create daily_counts --view daily_counts_mv \
  --from 2025-01-01 --to 2025-07-01 --strategy partition
```

This writes three files to `backfills/daily_counts/`. Review them and commit them.

| File | Purpose |
| --- | --- |
| `backfill.json` | The tables, range and batch settings, and the [definitions that `create` checked](#if-a-definition-changes) |
| `backfill.sql` | The `INSERT` that runs once per batch |
| `verify.sql` | A query that checks the copied rows against the source |

`create` supports the most common aggregating views. See [what `create` supports](#what-create-supports). For anything else, [write the job yourself](#write-a-job-yourself).

### 2. Check the plan

```sh
npx clickbox backfill plan daily_counts
```

The plan lists each batch with an estimate of its rows and size. It reads metadata only and never scans your rows. It also doesn't compare the view and its tables with the definitions in the job. `run` does that before it copies anything.

### 3. Run one batch, then the rest

Try a single batch first, look at the progress, then continue.

```sh
npx clickbox backfill run daily_counts --ingestion-paused --batches 1
npx clickbox backfill status daily_counts
npx clickbox backfill resume daily_counts --ingestion-paused
```

Clickbox verifies every batch, then the full range. When `status` reports `verified`, you can start writing to the source table again.

## What `create` supports

The view must read one table and contain only `SELECT`, `FROM`, `WHERE` and `GROUP BY`. Clickbox refuses other views and tells you which part it can't handle.

| Part of the view | Supported |
| --- | --- |
| Keys | One or more columns of the source table, or [`toDate` of a `DateTime`](#days-of-a-datetime). One of them must be an unsigned integer of up to 64 bits, a `Date`, a `DateTime` in UTC or without a time zone, or `toDate` of a `DateTime`. |
| Aggregates | `count()`, and `sum`, `min` or `max` of one column. For `AggregatingMergeTree`, also the [states](#aggregate-states) of these, of `avg` and `uniqExact`. |
| `WHERE` | [Columns compared with fixed values](#views-with-where), such as `status = 'paid'` |
| Destination | `MergeTree`, `SummingMergeTree`, `AggregatingMergeTree` or `Memory`, with exactly the columns that the view returns. A `Memory` table must have `max_rows_to_keep` and `max_bytes_to_keep` at 0, the default |

This view has two keys and two aggregates.

```sql
CREATE TABLE daily_sales (day Date, country String, orders UInt64, revenue Int64)
ENGINE = SummingMergeTree ORDER BY (day, country);

CREATE MATERIALIZED VIEW daily_sales_mv TO daily_sales AS
SELECT day, country, count() AS orders, sum(amount) AS revenue
FROM sales GROUP BY day, country;
```

```sh
npx clickbox backfill create daily_sales --view daily_sales_mv \
  --from 2025-01-01 --to 2025-07-01 --strategy partition
```

`--strategy partition` needs a source table that is partitioned by `day`, for example with `PARTITION BY toYYYYMM(day)`. For other tables, use [`--strategy range`](#choose-a-batch-strategy).

Batches are split by the key that is a date, a time or an unsigned integer. If several keys qualify, choose one with `--range-column day`. Use the name of the column in the source table, or the alias of a `toDate` key.

Some views are refused because the result could be wrong or could not be checked. You can still [write the job yourself](#write-a-job-yourself).

- **Sums and averages of anything but integers and decimals.** This includes `avgState` of a `DateTime`.
- **Float columns, and types that contain floats, such as `Point`.** The order of the rows changes a float sum, so a correct copy can look wrong. Use a `Decimal`, or write the job yourself with a tolerance that suits your data.
- **A destination type that differs from the result.** ClickHouse can shorten a large sum to fit a smaller type without an error. The message names the type to use. A count can also use a wider integer, such as `UInt128`.
- **Columns whose value can change between reads.** ClickHouse computes an `ALIAS` column on every read. It does the same for a `DEFAULT` or `MATERIALIZED` column in rows that are older than the column. Clickbox accepts a constant, another column, and the [expressions listed below](#expressions-that-create-accepts). The same applies to columns of the destination. A column that was in the original `CREATE TABLE`, such as `ts DateTime DEFAULT now()`, is stored with every row and always works. For a table that you pulled from a server, Clickbox can't see whether a column was added earlier.
- **A destination `TTL` that changes values.** That is a `TTL` on a column, or one with `GROUP BY`. A `TTL` that deletes whole rows works.
- **`SummingMergeTree` that would merge the wrong rows.** Every key must be in `ORDER BY`. `ORDER BY` and `PARTITION BY` may otherwise use only the [expressions listed below](#expressions-that-create-accepts). If you list columns, as in `SummingMergeTree(revenue)`, the list must include every count and sum. `min` and `max` are refused, because this engine would add them up. A `TTL` on the table may use only a date or time key, with or without an interval, such as `day + INTERVAL 1 YEAR`. The setting `ttl_only_drop_parts` can't be combined with it.

`SummingMergeTree` deletes a row when all its sums are zero. If the view has no `count()`, the check ignores such groups, because a missing row is then correct. It still fails if an empty group has a value in the destination, or the other way round. If one of the sums is `Nullable`, add `count()` to the view, so that every group stays visible.

If merges change or remove rows in the source, as with `ReplacingMergeTree` or a `TTL`, the source can give another result after the copy. The check then fails, even though the copy was right when it ran. Write the job yourself for such a table, with a query and a check that suit your data.

### Views with `WHERE`

A view can count only some of the rows.

```sql
CREATE MATERIALIZED VIEW paid_orders_mv TO paid_orders AS
SELECT day, count() AS orders FROM orders
WHERE status IN ('paid', 'sent') AND amount > 0 GROUP BY day;
```

`create` puts the filter into `backfill.sql` and `verify.sql`, and as `filter` into `backfill.json`.

The filter can compare a column with fixed values. Combine comparisons with `AND`, `OR`, `NOT` and brackets.

| Type of the column | Comparisons | Values |
| --- | --- | --- |
| `Int8` to `Int64`, `UInt8` to `UInt64`, `Decimal` | `=`, `!=`, `<`, `<=`, `>`, `>=`, `BETWEEN`, `IN`, `NOT IN` | Whole numbers that the type can hold, up to 9007199254740991 |
| `String` | The same, `LIKE` and `NOT LIKE` | Strings |
| `Date` | As for numbers | Days such as `'2026-01-31'` |
| `DateTime` with a time zone in its type | As for numbers | Times such as `'2026-01-31 08:00:00'` |
| `Enum` | `=`, `!=`, `IN`, `NOT IN` | Its labels, except whole numbers such as `'1'` |
| `Bool` | `=`, `!=`, or the column alone, as in `WHERE paid` | `true`, `false`, 1 and 0 |

Every column can also use `IS NULL` and `IS NOT NULL`, and can be `LowCardinality`. `IN` and `NOT IN` don't work for a `Nullable` column, because the setting `transform_null_in` changes which rows they find. Use `=` with `OR`, or `!=` with `AND`.

`create` refuses everything else, and says why. A view filters with the settings of whoever inserts, and at the time of the insert. With `now()`, a function, a subquery or a `DateTime` without a time zone, the backfill could find other rows than the view did.

The backfill filters rows by the values that they have now. If you changed the `status` of an old row after the view had read it, the backfill counts it by its new status.

`run`, `resume` and `reverify` check that `backfill.json`, `backfill.sql`, `verify.sql` and the definition of the view have the same filter. They stop if you edit one of these files, other than its spaces. They also stop if the source changed so that `create` would refuse the filter now, for example because a column became `Nullable`. To change the filter, change the view and create a new job. A [job that you write yourself](#write-a-job-yourself) can't have a `filter`.

### Days of a `DateTime`

A view can turn a `DateTime` into days.

```sql
CREATE TABLE daily_orders (day Date, orders UInt64) ENGINE = SummingMergeTree ORDER BY day;

CREATE MATERIALIZED VIEW daily_orders_mv TO daily_orders AS
SELECT toDate(ts) AS day, count() AS orders FROM purchases GROUP BY day;
```

```sh
npx clickbox backfill create daily_orders --view daily_orders_mv \
  --from 2025-03-01 --to 2025-04-01 --strategy range --batch-size 7
```

**`--from` and `--to` are days as the view writes them, not days in UTC.** If `ts` is a `DateTime('Asia/Tokyo')`, `--from 2025-03-01` starts at midnight in Tokyo, which is 15:00 UTC on 28 February. Each day is copied as a whole, including days with 23 or 25 hours.

| Key | Time zone of the days |
| --- | --- |
| `toDate(ts)` of a `DateTime('Asia/Tokyo')` | The one in the column's type |
| `toDate(ts, 'Asia/Tokyo')` | The one in the key |
| `toDate(ts)` of a `DateTime` | The server's. If the session that created the table had its own `session_timezone`, that one counts until the server restarts or loads the table again. |

For a new table, name the time zone in the column's type or in the key. Without one, the days depend on the configuration of the server and on who created the table. The `session_timezone` of later sessions has no effect.

- **Before the job,** a changed time zone can make ClickHouse skip rows, because a table keeps the days from when they were written. The job then stops, usually before it copies anything. If only single batches skip rows, it stops at the end, when the final check fails. See [If ClickHouse skips rows](#if-clickhouse-skips-rows).
- **During the job,** the time zone of the column must stay the same. Otherwise a day could be split between two batches, and rows could be lost. If neither the type nor the key names a time zone and the job splits its batches by that key, Clickbox records the one in use when the job starts, compares it with every batch and stops if it differs. If the job splits by another key, only the final check notices the change. If the server's time zone changed, set it back and `resume`. Otherwise create a new job with a [new destination](#fill-a-new-destination).
- **After the job,** a changed time zone still changes the days that the view writes, so later rows no longer match the copied ones.
- **With several replicas,** all of them must have the same time zone. Clickbox can't check this, because it doesn't know which replica ran a batch.

`toDate(ts, 'Asia/Tokyo')` needs `--strategy range`, because the partitions may follow another time zone. Jobs that split batches by `toDate` run one batch at a time. `toDate` of a `DateTime64` or `Date32` is refused, because it turns a time outside the years 1970 to 2149 into another day.

### Aggregate states

An `AggregatingMergeTree` can store states, and plain results in `SimpleAggregateFunction` columns. Every key must be in `ORDER BY`. An aggregate in a column with any other type is refused, because this engine would keep only one of its values. The same [rule for a `TTL`](#what-create-supports) applies as for `SummingMergeTree`.

```sql
CREATE TABLE daily_users (
  day Date,
  orders SimpleAggregateFunction(sum, UInt64),
  average AggregateFunction(avg, Int32),
  users AggregateFunction(uniqExact, UInt64)
) ENGINE = AggregatingMergeTree ORDER BY day;

CREATE MATERIALIZED VIEW daily_users_mv TO daily_users AS
SELECT day, count() AS orders, avgState(amount) AS average, uniqExactState(user_id) AS users
FROM sales GROUP BY day;
```

The ClickHouse user that runs the job must have `aggregate_functions_null_for_empty = 0`, the default. With 1, ClickHouse refuses to insert a `sum` state, and the batch stays uncertain.

How `verify.sql` compares a state depends on the function.

- **`count`, `sum`, `min`, `max` and `avg`** are compared by their stored bytes. This finds rows that were added twice, which an average alone would hide.
- **`uniqExact`** is compared by its values. The check fails if any value is missing or extra.

`create` refuses `uniqState`. A large `uniq` state keeps only a sample of its values, so Clickbox can't prove that a copy is right. [Write the job yourself](#write-a-job-yourself) if your table stores `uniq` states. A new table can use `uniqExact`, which needs more memory and storage. Don't change the type of an existing column, because ClickHouse can't read one state as the other.

The check compares what the table returns after merging. It accepts a missing or duplicated row that changes nothing, because your results are still correct. For example, a `min`, `max` or `uniqExact` state that was built from only some of the source rows passes if its result is the same. The same is true for a sum when the extra rows add up to zero, and for an average of only `NULL` values. Add `count()` to the view if you want the number of source rows checked too. Without a count, `verify.sql` has a comment that says so.

### Expressions that `create` accepts

These always give the same value. Clickbox refuses every other expression and names it in the message.

| Expression | Of |
| --- | --- |
| `+`, `-`, `*`, `intDiv`, `%` | Integers |
| `cityHash64`, `sipHash64` | Integers, `String`, `FixedString`, `UUID`, `Date`, `DateTime` |
| `toYYYYMM`, `toYYYYMMDD`, `toYear`, `toQuarter`, `toMonth` | `Date`, `DateTime` |
| `toDate`, `toMonday`, `toStartOfWeek`, `toStartOfMonth`, `toStartOfQuarter`, `toStartOfYear` | `Date`, `DateTime` |
| `toStartOfDay`, `toStartOfHour` | `DateTime` |

This list applies to the keys of a `SummingMergeTree` or `AggregatingMergeTree`, and to columns that ClickHouse computes. A `MergeTree` or `Memory` destination can use any key.

A date function of a `DateTime` depends on a time zone. In a computed column, the type must name it, as in `DateTime('UTC')`. In a key, ClickHouse uses the time zone of the server if the type has none, so don't change that time zone later.

## Choose a batch strategy

| Strategy | Use it when | Example |
| --- | --- | --- |
| `partition` | The source table is partitioned by the date or time you are filling | `--strategy partition` |
| `range` | You want fixed-size batches of days, hours, months or integers | `--strategy range --batch-size 7 --unit day` |

A job can have up to 10,000 batches. Partition batches are trimmed to your range, and empty months still get a batch and a check.

| Range column | Partition keys that work with `partition` | Units that work with `range` |
| --- | --- | --- |
| `Date` | Column itself, `toDate`, `toYYYYMMDD`, `toYYYYMM` | Days or calendar months |
| `DateTime` | `toDate`, `toYYYYMMDD`, `toYYYYMM` on `DateTime('UTC')` | UTC hours or days |
| `toDate` of a `DateTime` | `toDate`, `toYYYYMMDD`, `toYYYYMM` of the same column | Days or calendar months |
| Unsigned integer | Use `range` | A plain number with no unit |

Write dates as `YYYY-MM-DD`. Write timestamps with whole seconds and an offset, such as `2025-01-01T01:00:00+01:00`. Clickbox converts them to UTC. Integers must be non-negative and within JavaScript's safe integer range.

Always pass `--strategy`, including for integers. Without it, a job for one integer key and `count()` can use the [older format](#older-integer-jobs), which verifies the whole range only at the end.

## Run batches in parallel

A job runs one batch at a time by default. Set `--concurrency` from 1 to 8 when you create it. To slow a job down later, pass a lower number to `run` or `resume`.

Each batch can use several ClickHouse threads, so set `max_threads`, `max_memory_usage` and account quotas for the combined load.

Parallel jobs have two extra rules, which Clickbox checks before it starts.

- The job copies matching columns including the range column, or groups by that column and writes its count.
- The destination is a `Memory`, `MergeTree` or `ReplicatedMergeTree` table that no other view reads from.

Use `--concurrency` for this, not several `run` commands. If two runs of one job overlap, each one checks before every insert that no other run has written that batch or finished the job, and stops if so. Version 0.8.0 and earlier do not check this and can write rows twice.

## Follow progress

`status` shows each batch with its range, state and attempt ID. Add `--json` for counts per state, estimates and timings.

- **Estimates** come from the size of stored partitions. A partly covered partition counts in full, and estimates are missing when the account can't read `system.parts`.
- **Worker time** adds up all workers and leaves out pauses.
- **ETA** is approximate, and appears only while the job is running and some batches have finished.
- **`running`** means a batch is visible in `system.processes` on the replica you are connected to.

## Pause and resume

```sh
npx clickbox backfill pause daily_counts
npx clickbox backfill resume daily_counts --ingestion-paused
```

A pause lets running batches finish and starts no new ones. Wait for the `run` command to exit before you resume. Keep writes to the source table stopped the whole time, even while the job is idle.

`resume` skips batches that already finished. `--batches N` also stops a job after N new batches.

## Fix a stopped job

| What happened | What to do |
| --- | --- |
| Verification failed | Find and correct the data, then `resume`. Finished batches are checked again without inserting twice. |
| The account lacks permission on the destination | Grant what the error names, then run the job again. |
| The server doesn't let Clickbox change a setting | Set the value that the error names for your ClickHouse user, then run the same command again. With `group_by_overflow_mode = 'any'`, for example, ClickHouse skips groups without an error, in the copy and in the check. Clickbox sends safe values itself where the server allows it. |
| The error is `AMBIGUOUS_COLUMN_NAME` and your ClickHouse user has `enable_analyzer = 0` | Set it to 1, the default, then run the same command again. |
| The error says that a migration has run or started since the backfill began | The batch was not sent. Wait for the migration, then run the job again. If the migration changed or swapped one of the job's tables, first check that the job still copies what you want. It starts from the beginning if it has copied nothing yet. |
| The error says that a migration ran in the meantime | Every batch is written, but the job is not verified. If the migration has nothing to do with the job, check `status`: `reverify` if it says `needs verification`, and `resume` if not. Otherwise see [After a schema change](#after-a-schema-change). |
| The error says that another run is or was working on the backfill | The batch was not sent, so no rows are written twice. Make sure that no other run is active, then check `status`. If the job is not verified, run it again. Two runs that only check the same batches do no harm, because a check only reads. |
| The connection dropped and the batch is uncertain | Use `resolve`, as shown below. |
| A batch is slow although the source has a projection for its query | Jobs don't use projections, because one can hold days from before the time zone changed. |
| ClickHouse stopped a batch at a limit, such as `max_rows_to_group_by` | The batch is uncertain, because some rows can already be written. Check the destination for rows of that batch. Then raise the limit, or create another job with smaller batches for an empty destination. |
| The view or a table changed after `create` | See [If a definition changes](#if-a-definition-changes). |
| The time zone of the column changed during a job | See [Days of a `DateTime`](#days-of-a-datetime). |
| A limit or a lost connection stopped the read that checks that ClickHouse finds every row | Raise the limit that the error names, then `resume`. Nothing wrong was found. See [If ClickHouse skips rows](#if-clickhouse-skips-rows). |
| ClickHouse skips some rows of the source | See [If ClickHouse skips rows](#if-clickhouse-skips-rows). |
| The job files or tables changed | Restore them. Clickbox won't continue a job whose inputs changed. |

Clickbox never repeats an insert that may have worked, because that could duplicate rows. Instead, `resolve` looks for proof in the server's query log.

```sh
npx clickbox backfill resolve daily_counts --batch 3
npx clickbox backfill resume daily_counts --ingestion-paused
```

Leave out `--batch` when only one batch is uncertain. Before you run `resolve`, confirm that the old process has exited, wait for the query log to flush and connect to the replica that ran the batch. If the log has no clear proof, the job stays blocked and you need to inspect the data yourself. A missing log entry does not prove that the batch never ran. Never delete saved progress to force a retry.

A slow batch isn't cut off. The CLI waits up to an hour for a response. See [long-running statements](recovery.md#long-running-statements) to change that.

## Make a migration wait for a backfill

Some migrations are only safe after the backfill, such as dropping an old column once its replacement is filled. Put `requires.json` beside that `migration.sql`.

```json
{"backfill":"daily_counts"}
```

`migrate apply` stops with a non-zero exit code until the job is verified. Run it again afterwards.

## After a schema change

`verified` means that the destination matched the source when Clickbox compared them. Rows that are added or changed later don't change that status. A later schema change can turn it into `needs verification`, but not if the tables end up looking the same.

Don't run migrations on the source, the destination or the view while a job is unfinished, also while it is paused. Batches before and after the change could then follow different values.

If any migration runs while `run`, `resume` or `reverify` is working, also one on other tables, the command stops before it records the job as verified. If the migration didn't change the tables or the view of the job, `resume` repeats only the checks and inserts nothing again. If `status` says `needs verification`, use `reverify` instead.

If it did change them, Clickbox can't tell whether earlier batches still fit. For example, a column that was dropped and added again looks the same but has other values. Compare the migration with the columns and the view that the job uses. If it changed their values, start over with a new destination table and a new job. If it only changed the schema, check `status`. `needs verification` means that every batch was copied and checked, so [`reverify`](#verify-a-job-after-its-schema-changed) can finish the job. If the job is blocked, restore the earlier schema, then `resume`.

Clickbox doesn't notice a migration between two runs of a job, or a change made by hand, that left the tables looking the same. It also misses a migration that began before the run and continues only after the last check. If a migration changed the schema and changed it back, `status` can still say `verified` from before, although values changed.

### Verify a job after its schema changed

Adding an unused column to the source table usually leaves a job valid. If `status` reports `needs verification`, every batch had already finished and been checked, but a table has changed since. Check the change, then run the verification again.

```sh
npx clickbox backfill reverify daily_counts --ingestion-paused
npx clickbox migrate apply
```

`reverify` never inserts rows. It can't approve an uncertain batch, a different range, changed job SQL or a recreated table. It also can't tell whether earlier batches used other values, for example of a column that was dropped and added again. A new job with a new destination table is then the safe way.

If the job as a whole was never verified before the change, `reverify` is stricter. It stops and names the reason if:

- the view or the destination changed,
- a source column that the job uses, also through a default or an alias, is gone or has another type, default or TTL, or a new column has a name that the job uses,
- anything else in the source changed, such as an index or a setting,
- a column that the job uses was added again with a default that can give other values each time, such as `now()`,
- the job has no [`checked` definitions](#if-a-definition-changes).

Restore the earlier definition and check `status` again, or start over with a new destination table and a new job. If you restore the original schema, one `resume` finishes the job, even after a `reverify`. If the schema changed before every batch was copied and checked, the job is blocked until you restore the original schema.

Upgrade Clickbox everywhere, including CI, before you use `reverify` on such a job. Version 0.9.0 and earlier then report `Inconsistent journal` for it, and migrations that wait for the job stay blocked there.

For a job that was verified before, `reverify` proves that the destination still matches the job's own SQL. It doesn't compare the current view with the job. If the view's query changed, new rows can follow another rule than the copied ones, even though `reverify` passes.

### If a definition changes

`create` checks the view and its tables as they are when you run it, and stores their definitions as `checked` in `backfill.json`. If one of them changes later, the copied rows could be wrong, so `run` and `resume` compare them and stop.

| When | What is compared |
| --- | --- |
| Before the first batch | The source, the destination and the view |
| After the first batch, until the job is verified | The view. A change to a table that can affect the copied rows already stops the job. |
| `reverify` of a job that was never verified | The view, the destination and [the source, except columns that the job doesn't use](#verify-a-job-after-its-schema-changed). For a used column, its type, default and TTL count, but not its codec or comment. |
| Just before the job is recorded as verified | The view, in case it changed during a long run. Clickbox also looks for [migrations that ran in the meantime](#after-a-schema-change). |

Otherwise any change counts, even a comment or a new column that the job doesn't use.

- **Before the first batch,** delete the job's directory and create the job again. If you edited the job, you can compare it with the new definitions yourself and remove `checked` from `backfill.json`. You then accept the risk that the job copies wrong rows. A job for a [view with `WHERE`](#views-with-where) needs `checked`, so create it again.
- **After a batch,** restore the view that the job was created for and `resume`. Otherwise inspect the destination and start over with an empty table and a new job. Don't remove `checked` to get past the error: some rows would then follow the old query and some the new one. Don't edit the definitions in it either, because Clickbox can only compare what they say.

On a new database, all migrations run before a job that none of them waits for. If a later one changes the view, the old job stops there too. A migration that [waits for the job](#make-a-migration-wait-for-a-backfill) prevents this, because the job then runs before the later changes.

Jobs that you wrote yourself, or created with an older version, have no `checked` and run without this comparison. `plan` says when a job has none.

Use the same version of Clickbox everywhere before you commit a new job. Version 0.8.0 and earlier refuse a job with `"version": 2` and `checked` as `Invalid version 2 backfill.json`. They run a job without a version, but ignore the field and compare nothing.

## If ClickHouse skips rows

ClickHouse can skip rows that a query should find, without an error. There are two known causes:

- **The time zone changed after rows were written.** ClickHouse stores the results of expressions in a partition key, a sorting key or a skip index, such as the month in `PARTITION BY toYYYYMM(ts)`. It computes them in the time zone of the column when a row is written. If that changes later, it can skip some of these rows, even when a query filters by `ts` itself.
- **The files of a dropped index are still there.** If the cleanup was stopped and a new index has the same name, ClickHouse reads the old files for it. See [A stopped cleanup](recovery.md#a-stopped-cleanup).

A backfill and its check would then miss the same rows. So `run`, `resume` and `reverify` count the rows of the job with and without its `WHERE`, which includes the filter of the view, before the first batch and before the final check. If the counts differ, the job stops.

If only single batches skip rows, these counts can be equal, because the whole range still finds every row. The final check of the job then fails, and the job is never `verified`. [Copy the source](#copy-the-source) and use a [new destination](#fill-a-new-destination).

If the counts differ, the error says which of these applies:

- **An index holds wrong values,** from a stopped cleanup or from before a new time zone. Rewrite the table as described in [A stopped cleanup](recovery.md#a-stopped-cleanup), which also builds its indexes again. Then run the job again or `resume`. If the final check fails after that, some batches missed rows. Then [fill a new destination](#fill-a-new-destination).
- **The rows were stored under another time zone,** and the partition key or the sorting key still uses it. [Copy the source](#copy-the-source) for the backfill. `clickbox rebuild` can't do this if the source is partitioned by a time: its check of a batch looks for the rows under their old partition and stops.

**If `reverify` stops,** don't empty the destination. The view may have added newer rows to it. [Compare it with the source](#check-a-job-from-version-080-or-earlier), and [fill a new destination](#fill-a-new-destination) if rows are missing.

### Queries that Clickbox can't check

For this comparison, Clickbox must be sure that only the range decides which rows the job reads. It stops if something else in the query could change that. It also stops for `DISTINCT`, `FINAL` and window functions: ClickHouse can run them for each partition alone, and after a time zone change the rows of one day or key can lie in two partitions. The destination could then get rows twice, or wrong values. Jobs from `backfill create` never do this. In a job that you wrote yourself, these stop if the source is `events` and the range column is `id`:

| In `backfill.sql` | Example | Instead |
| --- | --- | --- |
| Another column or an expression with that name | `SELECT user_id AS id` or `SELECT id + 1 AS id` | Use another alias, or none. `INSERT INTO copies (id)` doesn't need one. |
| The column with its table, under that name | `SELECT events.id AS id` | `SELECT id` |
| `REPLACE` | `SELECT * REPLACE (user_id AS id)` | List the columns |
| The same in a subquery | `id IN (SELECT user_id AS id FROM users)` | Use another alias, or none |
| A name in `WITH`, or of a table | `WITH 5 AS id` or `FROM events AS id` | Use another name |
| An alias from a parameter | `SELECT user_id AS {name:Identifier}` | Write the name |
| `DISTINCT` | `SELECT DISTINCT toDate(ts)` | `GROUP BY toDate(ts)`. `count(DISTINCT x)` is fine. |
| `FINAL` | `SELECT id, name FROM events FINAL` | See [tables that need `FINAL`](#tables-that-need-final) |
| A window function | `count() OVER (PARTITION BY toDate(ts))` | Calculate it when you query the destination |
| A second filter, also in a subquery: `PREWHERE`, `HAVING`, `QUALIFY`, `SAMPLE`, `LIMIT` or `JOIN` | `PREWHERE paid = 1` | Copy the rows that you need into another table, and use that as the source. Or filter when you query the destination. |
| A `WHERE` in a subquery | `id IN (SELECT id FROM users WHERE …)` | The same |
| `UNION`, `INTERSECT` or `EXCEPT` in a subquery | `id IN (SELECT … UNION ALL SELECT …)` | Copy the rows that you need into another table |
| Any `WITH` that names a query | `WITH u AS (SELECT …)` | Write it as a subquery |
| `APPLY` | `SELECT COLUMNS('x') APPLY(toString)` | List the columns |
| A list of column names for a table | `FROM events AS e(id, name)` | Leave out the list |

`SELECT id`, `SELECT id AS id`, `SELECT *`, `SELECT id AS event_id`, `WITH 5 AS n`, `GROUP BY` and `ORDER BY` are fine. A job that an older version started stops too, before its next batch.

The table in `FROM` must be the source alone. A join or `ARRAY JOIN` next to it is refused in every job.

If SQL reads the name of the range column as a value, such as `null` or `true`, put it in backticks. Otherwise the job is refused.

### Tables that need `FINAL`

A backfill can't use `FINAL`. If the source is a `ReplacingMergeTree`, this query copies only the newest version of each row:

```sql
INSERT INTO latest_events (id, name, amount, version)
SELECT id, untuple(argMax(tuple(name, amount, version), version))
FROM events
WHERE id >= {from:UInt64} AND id < {to:UInt64}
GROUP BY id
```

**It is only right if all of this is true:**

- The engine is `ReplacingMergeTree(version)`, with a version column and without an `is_deleted` column.
- The sorting key of the source has only plain columns, and `GROUP BY` lists all of them.
- The range column of the job is one of them. Otherwise an old version of a row can be in the range although the newest one is not.
- All other columns that you copy are in the one `tuple`. A separate `argMax(name, version)` skips `NULL` and brings back an older name.
- No two rows with the same key have the same highest version. `FINAL` takes the row that was inserted last, but this query can take the other one.

**Otherwise Clickbox can't do this backfill.** That includes every other engine that needs `FINAL`, such as `CollapsingMergeTree`.

**If the setting `final` is on** for your ClickHouse user or in `CLICKBOX_URL`, jobs stop as well, also those from `backfill create`. A backfill reads every stored row, as a live view does. If that is what you want, add `clickhouse_setting_final=0` to `CLICKBOX_URL`.

### What the check costs

Every job does this, also one that was already running when you upgraded the CLI. So each job reads its range column of the whole table twice, which can take a while for a very large table.

A limit such as `max_rows_to_read` or `max_execution_time` can stop this read, and then the job stops too. That does not mean that rows are missing. The job only can't be `verified` without the comparison.

1. Raise the limit that the error names, in the settings profile or for your ClickHouse user. If the server lets you change it, you can also add it to `CLICKBOX_URL` for this command, for example `?clickhouse_setting_max_rows_to_read=0` for no limit.
2. If nothing was copied yet, run the same command again. Otherwise `resume`. Finished batches are not copied twice.

If the connection was lost or timed out during the comparison, only the second step is needed. The comparison writes nothing, so no batch becomes uncertain.

### Check a job from version 0.8.0 or earlier

These versions did not count the rows, so a job could finish as `verified` although rows are missing. Check a job if all of this is true:

- **The time zone may have changed after rows were written:** the one of the server, or the one of the session that created the table.
- **The job splits its rows by a `DateTime` without a time zone** (versions 0.6.0 to 0.8.0), or by an integer that the source turns into a time, as in `PARTITION BY toYYYYMM(toDateTime(id))` (all versions up to 0.8.0).
- **The source has such an expression** in its partition key, sorting key or a skip index.

Also check a job in these rarer cases (all versions up to 0.8.0):

- **The default of its range column changed** before the job ran, and that column was added to a table that already had rows. ClickHouse 26.8 and later can then remember an old answer for the filter of the job.
- **The source had an index or a projection whose cleanup was stopped,** and a new one with the same name was added.
- **You wrote the job yourself, and it groups by an expression such as `toDate(ts)`.** After a new time zone, a projection or the sorting key can then give rows an old day.
- **You wrote the job yourself, and it uses `FINAL`, `DISTINCT` or a window function.** After a new time zone, the destination can have rows twice or wrong values. The query below doesn't show this. [Fill a new destination](#fill-a-new-destination) with a query that Clickbox accepts, and compare the two tables. See [the table above](#queries-that-clickbox-cant-check), and for `FINAL` [this section](#tables-that-need-final).

Compare the destination with the source, and read both without a `WHERE`. For a view with `SELECT ts, count() AS n FROM events GROUP BY ts` and a job for January 2025, run this query with your own tables and range:

```sql
SELECT
  ts,
  sum(expected) AS in_source,
  sum(copied) AS in_destination
FROM (
  SELECT
    ts,
    countIf(ts >= toDateTime('2025-01-01 00:00:00', 'UTC') AND ts < toDateTime('2025-02-01 00:00:00', 'UTC')) AS expected,
    0 AS copied,
    countIf(ts >= toDateTime('2025-01-01 00:00:00', 'UTC') AND ts < toDateTime('2025-02-01 00:00:00', 'UTC')) AS source_rows,
    0 AS destination_rows
  FROM events
  GROUP BY ts
  UNION ALL
  SELECT
    ts,
    0 AS expected,
    sumIf(n, ts >= toDateTime('2025-01-01 00:00:00', 'UTC') AND ts < toDateTime('2025-02-01 00:00:00', 'UTC')) AS copied,
    0 AS source_rows,
    countIf(ts >= toDateTime('2025-01-01 00:00:00', 'UTC') AND ts < toDateTime('2025-02-01 00:00:00', 'UTC')) AS destination_rows
  FROM event_counts
  GROUP BY ts
)
GROUP BY ts
HAVING in_source != in_destination OR (sum(source_rows) > 0) != (sum(destination_rows) > 0)
ORDER BY in_destination > in_source DESC, ts
LIMIT 100
SETTINGS
  use_skip_indexes = 0, optimize_use_projections = 0, optimize_use_implicit_projections = 0,
  optimize_aggregation_in_order = 0, allow_aggregate_partitions_independently = 0,
  use_query_condition_cache = 0, use_query_cache = 0, skip_unavailable_shards = 0,
  apply_deleted_mask = 1, apply_patch_parts = 1, limit = 0, offset = 0,
  additional_table_filters = {}, additional_result_filter = '',
  read_overflow_mode = 'throw', read_overflow_mode_leaf = 'throw',
  timeout_overflow_mode = 'throw', timeout_overflow_mode_leaf = 'throw',
  group_by_overflow_mode = 'throw', sort_overflow_mode = 'throw',
  result_overflow_mode = 'throw', set_overflow_mode = 'throw',
  join_overflow_mode = 'throw', transfer_overflow_mode = 'throw',
  distinct_overflow_mode = 'throw', select_sequential_consistency = 1,
  final = 0, ignore_cold_parts_seconds = 0, parallel_replicas_count = 0,
  optimize_using_constraints = 0,
  empty_result_for_aggregation_by_empty_set = 0
```

The settings make sure that a limit of your profile causes an error instead of a wrong answer.

No rows means that nothing is missing. **Change it so that it counts what your view counts.** If the view has conditions, in a `WHERE` for example, add them to both `countIf` of the source. For a `sum` of a column that is not `Nullable`, use `sumIf(amount, …)` for `expected` only, and keep `countIf` for the row counts. They find a group that is missing although its sum is 0. A `SummingMergeTree` removes such groups itself, so there they are no mistake. If the view has more keys, add them next to `ts`. This query can't check anything else, such as the sum of a `Nullable` column, `min` or `uniqState`. For those, [fill a new destination](#fill-a-new-destination) and compare the two tables.

The result only counts if both tables still hold what the job copied. Rows that expired, were deleted or were replaced in one of the tables since then also show up as differences. So do rows that reached the source but not the view.

**Don't use the row counts of the source for this.** A count with and without `WHERE` can be equal today although the job missed rows, for example after a merge or once the time zone was set back.

### Copy the source

If the rows of the source were stored under another time zone, a backfill can read a copy instead. Your application and all views stay with the source, so nothing else changes.

1. Add a table for the copy to your schema, such as `events_copy`. Use a plain `MergeTree`, and give it only the columns that the query of the job reads, without `MATERIALIZED`, `ALIAS` or `TTL`.
2. Pause writes to the source, wait for running inserts, and keep writes paused until the new job is `verified`.
3. Copy all rows, without a `WHERE`. If this fails or its connection drops, some of its rows can still arrive later. Then never use this table, or another one with its name. Begin again with a table under a new name.

   ```sql
   INSERT INTO events_copy (ts, id)
   SELECT ts, id FROM events
   SETTINGS
     use_skip_indexes = 0, optimize_use_projections = 0, optimize_use_implicit_projections = 0,
     optimize_aggregation_in_order = 0, allow_aggregate_partitions_independently = 0,
     use_query_condition_cache = 0, use_query_cache = 0, skip_unavailable_shards = 0,
     apply_deleted_mask = 1, apply_patch_parts = 1, limit = 0, offset = 0,
     additional_table_filters = {}, additional_result_filter = '',
     read_overflow_mode = 'throw', read_overflow_mode_leaf = 'throw',
     timeout_overflow_mode = 'throw', timeout_overflow_mode_leaf = 'throw',
     group_by_overflow_mode = 'throw', sort_overflow_mode = 'throw',
     result_overflow_mode = 'throw', set_overflow_mode = 'throw',
     join_overflow_mode = 'throw', transfer_overflow_mode = 'throw',
     distinct_overflow_mode = 'throw', select_sequential_consistency = 1,
     final = 0, ignore_cold_parts_seconds = 0, parallel_replicas_count = 0,
     optimize_using_constraints = 0,
     empty_result_for_aggregation_by_empty_set = 0
   ```

4. Check the copy. Go on only if this returns `ok = 1`:

   ```sql
   SELECT
     (SELECT (count(), sum(cityHash64((ts, id)))) FROM events)
     = (SELECT (count(), sum(cityHash64((ts, id)))) FROM events_copy) AS ok
   SETTINGS
     use_skip_indexes = 0, optimize_use_projections = 0, optimize_use_implicit_projections = 0,
     optimize_aggregation_in_order = 0, allow_aggregate_partitions_independently = 0,
     use_query_condition_cache = 0, use_query_cache = 0, skip_unavailable_shards = 0,
     apply_deleted_mask = 1, apply_patch_parts = 1, limit = 0, offset = 0,
     additional_table_filters = {}, additional_result_filter = '',
     read_overflow_mode = 'throw', read_overflow_mode_leaf = 'throw',
     timeout_overflow_mode = 'throw', timeout_overflow_mode_leaf = 'throw',
     group_by_overflow_mode = 'throw', sort_overflow_mode = 'throw',
     result_overflow_mode = 'throw', set_overflow_mode = 'throw',
     join_overflow_mode = 'throw', transfer_overflow_mode = 'throw',
     distinct_overflow_mode = 'throw', select_sequential_consistency = 1,
     final = 0, ignore_cold_parts_seconds = 0, parallel_replicas_count = 0,
     optimize_using_constraints = 0,
     empty_result_for_aggregation_by_empty_set = 0
   ```

5. Copy the folder of the stopped job, such as `backfills/events_mv/`, to a new name. In its three files, replace the source with `events_copy`, and remove `checked` from `backfill.json`. If the stopped job has already copied rows, also use a [new destination](#fill-a-new-destination). Then run the new job.

Drop the copy once the job is `verified`.

### Fill a new destination

This repairs a destination with missing rows, for every view and engine. It leaves the old destination as it is, so nothing there is lost or counted twice. Don't insert only the missing rows by hand: a retry, a replica that is behind or a view behind the destination can then count rows twice.

1. Pause writes to the source, and wait for running inserts.
2. Add a new table with the definition of the destination to your schema, and a view of the same source that writes the same query to it. The old view stays, so both tables get new rows.
3. If other views read the old destination, they missed the same rows. Add new tables and views for them too, behind the new destination, before you fill it.
4. [Create a job](#fill-a-materialized-view) for the new view and run it. If you had to copy the source, use the job for the copy instead, with the new destination in its three files. The range must cover all rows of the source, not only those of the stopped job.
5. Resume writes, compare the new tables with the old ones, and switch your queries.

A migration that waits for a stopped job stays blocked, so let it wait for the new job.

Rows that expired or were deleted in the source won't be in the new destination. Neither will rows that something other than the view wrote to the old one. So keep the old tables and their views until you are sure that you don't need them. Until then you can drop the new ones at any time and begin again under other names.

## Replicated tables

Backfills also run in a project with [replicated tables](migration-reference.md#replicated-tables). A server copies only the rows that it already has, and a check on the same server doesn't notice what is missing. So before every batch and every check, Clickbox waits until every replica has all rows of the tables involved, their current definition, and no unfinished change such as `ALTER TABLE … DELETE`, `DROP PARTITION` or `OPTIMIZE … DEDUPLICATE`. These are the source, the destination, other tables that your two queries read, the tables that views fill from the destination, and the other tables that those views read. The wait ends after five minutes, and the message names the replica. Fix it, then run `resume`. It goes on from there and inserts nothing twice.

Any server can run any command, so you can pause on one and resume on another. Only `resolve` has to run on the server that got the batch, because only that one has it in its query log. Then `resume` works on any of them.

`reverify` waits in the same way. If the wait ends, the state of the job stays as it was. A migration that [waits for the job](#make-a-migration-wait-for-a-backfill) also waits until every replica has all rows of the destination and of the tables that views filled from it. A replica can have been away since the job was verified, and a `DROP TABLE` after it can't be undone.

**Before you start**

- Every replica must be online, and none may be added or removed during a run.
- Stop your writers, then flush the asynchronous inserts **on every server**. Each one has its own queue, and Clickbox can't see rows that still wait in one.
- The account needs `SELECT` on `system.zookeeper`, `system.clusters`, `system.database_replicas` and `system.replicas`. It must also be allowed to change `enable_parallel_replicas`, `deduplicate_insert`, `materialized_views_ignore_errors` and `insert_quorum`.

**What Clickbox refuses**

- Tables without a replicated engine, if the database has several replicas. Each server would have other rows.
- Dictionaries, table functions, other databases, and functions such as `hostName()` or `getSetting()` that name the server or read its configuration.
- A name after `IN`, such as `id IN chosen`, because it can be a table or a column. Write `IN (SELECT id FROM chosen)` for a table, and `has(chosen, id)` for an array column.
- Days of a `DateTime` column without a time zone. Use a column such as `DateTime('UTC')`, or name the zone in `toDate`.
- Jobs without `"version"` in `backfill.json`. Create them again.

**What it can't see**

- Other expressions that follow the time zone of the server, such as `toHour(ts)` or reading a time from text. Name a time zone in them, or make sure that all servers use the same one. The same goes for `ALIAS` columns, SQL functions of your own and views on the destination, if they use a dictionary or the server.
- When each server merges rows of engines such as `ReplacingMergeTree`, or deletes rows by `TTL`. As on one server, a batch copies the rows that are there at that moment.
- A mutation that somebody stopped with `KILL MUTATION`. Some replicas can have applied it and others not, for good, and nothing shows that later. If this may have happened, compare the servers. Run this on each one, with your tables:

  ```sql
  SELECT count(), sum(cityHash64(*)) FROM events;
  ```

### If the history of backfills is not replicated

Clickbox keeps the progress in `clickbox.backfills`, or in a table named like your [journal](configuration.md#project-configuration) with `_backfills` at the end. All servers must share it. If somebody created it without a replicated engine, commands that write stop, and Clickbox never converts it. Make sure that no job is running. Run `backfill status` for every job on every server and note which ones are verified, because you can't ask the old table later. Then rename it and create a new one:

```sql
RENAME TABLE clickbox.backfills TO clickbox.backfills_old;
CREATE TABLE clickbox.backfills AS clickbox.backfills_old
ENGINE = ReplicatedMergeTree ORDER BY (project, database_name, path, attempt);
```

The new table knows none of the earlier jobs:

- **A verified job** counts as never started. Don't run it again, because its destination has the rows. A migration that waits for it and is not applied yet stops with `Waiting for verified backfill`, even if it would have run before. One that is already applied doesn't change. To keep the job, copy its rows. Run this on the server where the job ran, with the ID from `migrations/.clickbox.json`, the target database and the name of the job:

  ```sql
  INSERT INTO clickbox.backfills
  SELECT * FROM clickbox.backfills_old
  WHERE project = '…' AND database_name = 'my_db' AND startsWith(path, 'daily_counts/');
  ```

  Do this only if `backfill status` on that server said `verified`, and only once. Afterwards, `backfill status` must say `verified` on every server.

- **An unfinished job** can't continue. Create a new one with an empty destination.

The same goes for jobs of an earlier journal, if you had to choose a new one for replicated tables. Use the names of both tables in these statements.

## Write a job yourself

For a plain copy or a more complex query, write the three files under `backfills/<job>/`. This job copies IDs in batches of 1,000.

`backfill.json` describes the job. `requires` is the directory name of a migration that must be applied first.

```json
{
  "version": 2,
  "source": "events",
  "destination": "copies",
  "requires": "20261218120000_create_copies",
  "range": { "column": "id", "type": "UInt64", "from": 0, "to": 100000 },
  "strategy": "range",
  "batchSize": 1000
}
```

For dates, use `"type": "Date"` or `"DateTime"`, and a batch size such as `{ "unit": "day", "count": 7 }`. Leave `batchSize` out with the `partition` strategy.

`backfill.sql` is one `INSERT` that uses the `from` and `to` parameters. A query that aggregates without `GROUP BY` writes one row for a batch without rows, even if `empty_result_for_aggregation_by_empty_set` is on for your user.

```sql
INSERT INTO copies (id) SELECT id FROM events
WHERE id >= {from:UInt64} AND id < {to:UInt64}
```

`verify.sql` returns one row with an `ok` column that is true or 1. It runs for each batch and again for the full range, so it must use both parameters. This one finds missing, extra and duplicate rows.

```sql
SELECT NOT EXISTS (
  SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}
  EXCEPT ALL
  SELECT id FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}
) AND NOT EXISTS (
  SELECT id FROM copies WHERE id >= {from:UInt64} AND id < {to:UInt64}
  EXCEPT ALL
  SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}
) AS ok
```

For dates, use `{from:Date}` and `{to:Date}`. For timestamps, Clickbox passes seconds since 1970, so convert them in both SQL files.

```sql
WHERE ts >= toDateTime({from:UInt32}, 'UTC')
  AND ts < toDateTime({to:UInt32}, 'UTC')
```

To split batches by the days of a `DateTime`, use the type `Date` and add `toDate`. It is `true` for `toDate(ts)`, or the name of the time zone for `toDate(ts, 'Asia/Tokyo')`.

```json
{
  "version": 2,
  "source": "orders",
  "destination": "daily_orders",
  "range": { "column": "ts", "type": "Date", "toDate": true, "from": "2025-03-01", "to": "2025-04-01" },
  "strategy": "range",
  "batchSize": { "unit": "day", "count": 7 }
}
```

The `WHERE` of `backfill.sql` then has to use the same expression.

```sql
WHERE toDate(ts) >= {from:Date} AND toDate(ts) < {to:Date}
```

## Limits

Clickbox doesn't handle continuous ingestion, automatic cutovers, partitions chosen by physical ID, `Date32` or `DateTime64`. Batches by hour, and batches of a `DateTime` that is not turned into days, follow UTC.

### Older integer jobs

Jobs with no `"version"` in `backfill.json` use the original format. They run one batch at a time and verify only the whole range at the end.

```json
{"source":"events","destination":"copies","from":1,"to":4,"batchSize":2,"requires":"20261218120000_create_copies"}
```

These jobs still work, except in projects with [replicated tables](#replicated-tables). Finish them with their original files. Don't convert a job that has started, and don't reuse its destination for another job.
