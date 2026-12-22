---
"clickbox-cli": minor
---

Accept `IF EXISTS` on `DROP TABLE`, `DROP VIEW` and `DROP COLUMN`. If no earlier migration created the object, `migrate plan` says that there is nothing to drop, and Clickbox records the statement without running it. It refuses the statement if the server has an object of that name that no migration created.

Accept `SETTINGS alter_sync` and `mutations_sync`, set to 1 or 2, at the end of an `ALTER TABLE`.
