---
"clickbox-cli": minor
---

Change the sorting key, primary key or partition key of a `MergeTree` table that holds rows. `clickbox rebuild create <table>` writes the migration from `schema/`, `clickbox rebuild run <table> --ingestion-paused` copies and compares the rows, and `clickbox migrate apply` swaps the tables. Writes must stay paused from the start of the copy until the swap. It works for plain `MergeTree` tables on one server, not on ClickHouse Cloud. See the new guide "Rebuild a table".

`migrate generate`, `migrate check`, `migrate rebase` and `schema push` leave out the old table that a rebuild keeps, until you drop it with `--drop-table`.
