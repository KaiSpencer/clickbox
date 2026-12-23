---
"clickbox-cli": minor
---

Support ordinary views in hand-written migrations: `CREATE VIEW`, `CREATE OR REPLACE VIEW` and `DROP VIEW`. Clickbox checks each view offline, orders `schema/` by what the views read, and gives typed queries the columns of the view.

ClickHouse keeps the columns and types that a view had when it was created. Clickbox refuses a migration that would leave a view with outdated types, and `migrate plan` names the views that miss a new column.

`CREATE OR REPLACE VIEW` would silently delete a table with the same name, so Clickbox checks the target again right before it sends the statement. After a lost connection it is never sent twice, and `migrate resolve` finds out whether it ran.

`migrate generate` and `adopt` cannot write changes to ordinary views or take them over yet.
