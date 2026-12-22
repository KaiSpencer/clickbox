---
"clickbox-cli": minor
---

`backfill create` now supports views that group by `toDate(ts)` or `toDate(ts, 'Asia/Tokyo')` of a `DateTime`. `--from` and `--to` are days in the time zone that the view uses, and days with 23 or 25 hours are copied as a whole.

Before the first batch, a job that splits its batches by such a day reads the time column of the whole table once. It stops if ClickHouse skips rows that were stored under another time zone, because the copy and its check would both miss them.

If neither the column nor the key names a time zone, such a job also records the one in use, and stops if it changes before the job is verified.

Upgrade the CLI everywhere before you commit such a job. Earlier versions refuse it with `Invalid version 2 backfill.json`.
