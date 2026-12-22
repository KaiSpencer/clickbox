---
"clickbox-cli": minor
---

Support materialized views with `REFRESH` and without `APPEND` in hand-written migrations. Each refresh replaces the whole `TO` table, so creating such a view needs approval. While it exists, Clickbox refuses changes and inserts to that table, because ClickHouse can undo them without an error. Drop the view, change the table and create the view again in one migration. This needs a database with the `Atomic` engine, so it does not work on ClickHouse Cloud. `migrate generate`, `migrate adopt`, `schema accept`, `schema restore` and `schema push` cannot create or change these views yet.
