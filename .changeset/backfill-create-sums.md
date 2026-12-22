---
"clickbox-cli": minor
---

`backfill create` now writes jobs for views with several keys, and for `sum`, `min` and `max` as well as `count()`. The destination can be a `MergeTree`, `SummingMergeTree` or `Memory` table. Choose the column to split into batches with `--range-column` when several keys qualify. Views whose result could not be checked exactly, such as sums of floats, are refused with the reason. This also applies to views with one key and `count()` whose destination could lose rows, such as a `ReplacingMergeTree` or a count stored as `UInt8`.

`backfill run`, `resume` and `reverify` now refuse to start if your ClickHouse user has settings that can leave rows out without an error, such as `group_by_overflow_mode = 'any'`. `backfill create` now requires the last migration that changes the view or one of its two tables, so a job can't run before that migration is applied.
