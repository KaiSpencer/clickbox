---
"clickbox-cli": minor
---

`migrate generate` and `migrate revert` support materialized views with `REFRESH` and without `APPEND`. A new query or schedule changes the view in place. When the table that the view replaces changes, the migration drops the view, changes the table and creates the view again. Creating such a view on an existing table needs `--allow-destructive`.
