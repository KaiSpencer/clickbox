---
"clickbox-cli": patch
---

Stop a migration that renames, drops or changes a table when an unmanaged materialized view reads that table through a join, subquery, `WITH` or `IN`. Before, only the table that triggers the view was checked. Adding a column is also stopped when an unmanaged view uses the table directly after `IN`.
