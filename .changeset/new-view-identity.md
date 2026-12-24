---
"clickbox-cli": patch
---

`migrate apply` no longer deletes the rows of a materialized view that took the name of one from your migrations. If a run created a view and then dropped it, someone could replace the view in between with one that has no `TO` table, and `DROP VIEW` deleted its rows without an approval. Clickbox now checks right before every `DROP VIEW` that the view still writes to a `TO` table.

It also compares the UUID of a table or view right before every statement that changes, renames or drops it. If someone replaced it, `apply` stops and that statement is not sent. Before, `DROP TABLE` or `DROP COLUMN` could reach the new table, and other changes could end with an unknown outcome. Databases with the `Ordinary` engine have no UUIDs, so Clickbox cannot detect a replacement of the same kind there.
