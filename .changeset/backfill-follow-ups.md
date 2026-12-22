---
"clickbox-cli": patch
---

Jobs from `backfill create` for a view with one key and `count()` into a `SummingMergeTree` or `AggregatingMergeTree` now add up the rows of a group in `verify.sql`. A correct copy could fail this check until ClickHouse merged the rows. Existing jobs keep their files.

`backfill create` refuses a `Memory` destination with `max_rows_to_keep` or `max_bytes_to_keep`, because the job could never pass its final check.

When a limit such as `max_rows_to_group_by` stops a batch, the error now names it. A backfill can also use columns that are called `settings` or `outfile`.
