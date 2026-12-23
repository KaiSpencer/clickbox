---
"clickbox-cli": patch
---

Fix backfills that could end as `verified` although rows were missing from the destination. ClickHouse can skip rows without an error, and the copy and its check then missed the same ones.

**Which versions and when:**

- **The time zone changed after rows were written** (the server's, or that of the session that created the table), and the source has an expression such as `toYYYYMM(ts)` or `toDate(ts)` in its partition key, sorting key or a skip index. This affects jobs over a time range of a `DateTime` without a time zone in 0.6.0 to 0.8.0. It also affects jobs over a range of integers that the source turns into a time, as in `PARTITION BY toYYYYMM(toDateTime(id))`, in all versions up to 0.8.0.
- **The default of the range column changed,** the column was added to a table that already had rows, and the filter of the job had been used before the change. This affects all versions up to 0.8.0 with ClickHouse 26.8 and later. We did not see it on 26.3.
- **The cleanup of a dropped index or projection was stopped,** and a new one with the same name was added. This affects all versions up to 0.8.0.
- **You wrote the job yourself, it groups by an expression such as `toDate(ts)`, and the time zone changed.** A projection or the sorting key could then put rows on an old day. This affects all versions up to 0.8.0.
- **You wrote the job yourself, it uses `FINAL`, `DISTINCT` or a window function, and the time zone changed** while the source is partitioned by a time. ClickHouse can run these for each partition alone, so the destination can have rows twice or wrong values although the job is `verified`. `FINAL` can also do this without a new time zone, if a setting such as `do_not_merge_across_partitions_select_final` is on. We saw it for `FINAL` with the default settings, and for the other two on ClickHouse 26.8.

If none of these applies to you, your jobs are not affected.

**How to find out:** compare the destination with the source, as described in [Check a job from version 0.8.0 or earlier](https://clickbox.dev/docs/backfills#check-a-job-from-version-080-or-earlier). Row counts of the source are not enough. For a job with `FINAL`, `DISTINCT` or a window function, fill a new destination and compare the two tables.

**How to repair:** [fill a new destination](https://clickbox.dev/docs/backfills#fill-a-new-destination). Don't empty the old destination, because it can have rows that the source no longer has.

**What changes:** a job now counts its rows with and without its filter, and stops if ClickHouse skips some. Jobs that have started get this check when you resume them. Their files and history stay valid.

**Some handwritten jobs now stop:** those whose `backfill.sql` gives the name of the range column to something else, as in `SELECT user_id AS id FROM events WHERE id >= …`, names a query with `WITH`, has a second filter such as `PREWHERE` or `HAVING`, or uses `DISTINCT`, `FINAL` or a window function. This includes jobs that have already started. Clickbox can't be sure then that the result is right. A job can't use `FINAL` at all, see [tables that need `FINAL`](https://clickbox.dev/docs/backfills#tables-that-need-final). For `DISTINCT`, use `GROUP BY`. The docs list [these queries and what to write instead](https://clickbox.dev/docs/backfills#queries-that-clickbox-cant-check). A range column with a name such as `null` or `true` now needs backticks in version 2 jobs, because SQL reads it as a value without them. Jobs from `backfill create` are not affected.

**Every job stops if the setting `final` is on** for your ClickHouse user or in `CLICKBOX_URL`, also a job from `backfill create` and one that has started. It applies `FINAL` to every table, so a job could write several versions of a row after a time zone change. A backfill now always reads every stored row, as a live view does. If that is what you want, add `clickhouse_setting_final=0` to `CLICKBOX_URL`.

**Every job now reads its range column in full twice,** before the first batch and before the final check. This includes a job that is already running when you upgrade the CLI, which gets at least the second read. A read limit such as `max_rows_to_read` or `max_execution_time` can stop it, and then the job stops too. The error names the limit and says that nothing wrong was found. Raise the limit and `resume`: finished batches are not copied twice.

**Jobs can get slower.** They no longer use projections, the query condition cache or grouping in stored order. If a job relies on a projection, its batches read more rows.
