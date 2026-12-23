---
"clickbox-cli": minor
---

`backfill create` now supports views that group by `toDate(ts)` or `toDate(ts, 'Asia/Tokyo')` of a `DateTime`. `--from` and `--to` are days in the time zone that the view uses, and days with 23 or 25 hours are copied as a whole.

Before the first batch and before the final check, a job that splits its batches by such a day reads the time column of the whole table. It stops if ClickHouse skips rows that were stored under another time zone, because the copy and its check would both miss them.

If neither the column nor the key names a time zone, such a job also records the one in use, and stops if it changes before the job is verified.

**Existing jobs can get slower.** `run`, `resume` and `reverify` no longer use projections of the source, and no longer group rows in the order in which they are stored, for any backfill. Both can count rows on a day that was computed before the time zone changed. If a job of yours relies on a projection, its batches read more rows, and a limit such as `max_rows_to_read` can stop them.

Backfills also no longer use ClickHouse's query condition cache. It can keep an old answer after the default of an added column changed. A job over that column could then copy nothing and still end as `verified`, if the same filter had been used before the change.

Upgrade the CLI everywhere before you commit such a job. Earlier versions refuse it with `Invalid version 2 backfill.json`.
