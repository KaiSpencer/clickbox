---
"clickbox-cli": minor
---

Migrations can now add and drop the projections of an existing table, with `ALTER TABLE … ADD PROJECTION` and `DROP PROJECTION`. `migrate generate` writes both, and replaces a projection whose definition changed. A new projection covers only rows that are inserted later, and `migrate plan` shows the statement that builds it for the others.

By default, `DELETE FROM` fails on a table with a projection, so adding the first one to an existing table needs approval, unless the table sets `lightweight_mutation_projection_mode`. On engines such as `ReplacingMergeTree`, Clickbox names the setting that ClickHouse needs. `migrate generate` now refuses a new or changed table that has a projection and `deduplicate_merge_projection_mode = 'ignore'`, because queries can then return wrong results. Existing migrations with that setting still work, with a warning.
