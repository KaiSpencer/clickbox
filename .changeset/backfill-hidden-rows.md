---
"clickbox-cli": patch
---

Stop a backfill when ClickHouse skips rows of its range. Before, such a job could end as `verified` although rows were missing from the destination.

**When rows can be missing:** the source has an expression such as `toYYYYMM(ts)` or `toDate(ts)` in its partition key, sorting key or a skip index, and the time zone of the server or of the column changed after rows were written. ClickHouse then skips some rows, in the copy and in its check. This affects:

- jobs over a time range of a `DateTime` without a time zone, in 0.6.0 to 0.8.0
- jobs over a range of integers that the source turns into a time, as in `PARTITION BY toYYYYMM(toDateTime(id))`, in all versions up to 0.8.0

There is a second, rarer case in all versions up to 0.8.0: the range column was added to a table that already had rows, its default changed later, and the filter of the job had been used before that change. ClickHouse 26.8 and later can then answer from its query condition cache. We did not see this on 26.3.

If neither applies to you, your jobs are not affected.

**Finished jobs:** compare the destination with the source, as described in [Check a job from version 0.8.0 or earlier](https://clickbox.dev/docs/backfills#check-a-job-from-version-080-or-earlier).

**Started jobs** get the new check when you resume them. Their files and history stay valid.

**Every job now reads its range column in full twice,** before the first batch and before the final check. This includes a job that is already running when you upgrade the CLI, which gets at least the second read. A read limit such as `max_rows_to_read` or `max_execution_time` can stop it, and then the job stops too. The error names the limit and says that nothing wrong was found. Raise the limit and `resume`: finished batches are not copied twice.
