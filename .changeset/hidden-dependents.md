---
"clickbox-cli": patch
---

Find more objects that break when a migration renames or drops a table. Clickbox now also stops for unmanaged `Alias` tables, window views, tables made from a table function such as `remote()` or `merge()`, dictionaries that read the table through `merge()` or in their `WHERE`, and tables with a constraint, projection, TTL or default that reads it in a subquery or with `hasColumnInTable`. Before, `migrate plan` and `migrate apply` did not mention them, and they failed after the change. If Clickbox cannot tell whether one of them uses the table, the rename or drop still runs.
