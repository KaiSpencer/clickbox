---
"clickbox-cli": patch
---

`migrate apply` no longer drops a materialized view that took the name of one from your migrations. If a run created a view and then dropped it, someone could replace the view in between with one that has no `TO` table, and `DROP VIEW` deleted its rows without an approval. Clickbox now records which view it created, and checks right before every `DROP VIEW` that the view still writes to a `TO` table. `DROP TABLE` and `DROP COLUMN` also check the table again right before the statement.
