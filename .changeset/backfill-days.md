---
"clickbox-cli": minor
---

`backfill create` now supports views that group by `toDate(ts)` or `toDate(ts, 'Asia/Tokyo')` of a `DateTime`. `--from` and `--to` are days in the time zone that the view uses, and days with 23 or 25 hours are copied as a whole.

If neither the column nor the key names a time zone, the days follow the server. Such a job records the server's time zone, and stops if it changes before the job is verified.

Upgrade the CLI everywhere before you commit such a job. Earlier versions refuse it with `Invalid version 2 backfill.json`.
