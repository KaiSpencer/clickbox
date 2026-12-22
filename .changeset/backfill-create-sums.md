---
"clickbox-cli": minor
---

`backfill create` now writes jobs for views with several keys, and for `sum`, `min` and `max` as well as `count()`. The destination can be a `MergeTree`, `SummingMergeTree` or `Memory` table. Choose the column to split into batches with `--range-column` when several keys qualify. Views whose result could not be checked exactly, such as sums of floats, are refused with the reason. This also applies to views with one key and `count()` whose destination could lose rows, such as a `ReplacingMergeTree` or a count stored as `UInt8`.

`backfill run`, `resume` and `reverify` now send safe values for settings that can make a copy or its check wrong without an error, such as `group_by_overflow_mode`. If the server doesn't allow that and your user has an unsafe value, they stop and name the setting and its safe value.

`requires` in `backfill.json` now names the latest migration that changes the view or one of its two tables, not always the one that creates the view. A job can't run before that migration is applied.
