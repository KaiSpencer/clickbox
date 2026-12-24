---
"clickbox": patch
"clickbox-cli": patch
---

Success now means that the rows were written, also for a table with the setting `async_insert = 1`.

ClickHouse can queue inserts into such a table although Clickbox sends `async_insert = 0`. If your account or client also had `wait_for_async_insert = 0` (the default is 1), an insert was reported as done before ClickHouse had checked its rows. Rows that it refused later were lost without an error. This affected `insert()`, writers and `INSERT` statements in migrations on every supported ClickHouse version, and `INSERT … SELECT` in commands, backfills and rebuilds since ClickHouse 26.10.

- `clickbox` now waits until such rows are written. If the account may not change this setting, the error names it.
- `clickbox-cli` now sends its writes with settings that stop ClickHouse from queueing them, and benchmarks wait for their rows. A `SETTINGS` clause in the SQL of a dev fixture still wins. Migrations do not accept one on an `INSERT` of rows. Before, a server that turned the setting on for all tables could also store the migration history under the wrong database, whatever `wait_for_async_insert` was. Later commands then did not find it, and `migrate status` showed applied migrations as pending.
- `migrate resolve`, `backfill resolve` and `rebuild resolve` no longer take the query log as proof for an insert that was queued without waiting, or if the log does not show whether it was.
