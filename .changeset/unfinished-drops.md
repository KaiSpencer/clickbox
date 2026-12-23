---
"clickbox-cli": patch
---

Fix an index or a column that is dropped and added again with the same name, which could give wrong query results. ClickHouse deletes the files of a dropped index or column in the background. Until that has finished, a new index with the same name could read the old files, and queries then missed rows without an error. If the deletion was stopped, for example with `KILL MUTATION`, a new column with the same name showed the old values.

You can be affected in two cases:

- The account that ran Clickbox has `alter_sync = 0`, which is not the default, and Clickbox dropped an index and added one with the same name. `migrate generate` does this for every changed index. Queries are right again once the deletion has finished. This concerns `clickbox-cli` 0.7.0 and 0.8.0.
- Somebody stopped the deletion after a `DROP INDEX` or `DROP COLUMN`, and the name was added again later. The table stays wrong until you repair it. This concerns `DROP INDEX` since 0.7.0, and `DROP COLUMN` in every release.

To repair an index, run `ALTER TABLE t CLEAR INDEX x`, wait until it has finished, and then run `ALTER TABLE t MATERIALIZE INDEX x`. Do this for every index that was added again after its deletion was stopped, or if you are not sure. To see whether queries missed rows, compare a `count()` with a filter with and without `SETTINGS use_skip_indexes = 0` while nothing writes to the table. Another result means that the index is wrong, but the same result does not prove that it is right. For a column, and for a rename that was stopped, see "A stopped cleanup" in the recovery guide.

`migrate apply`, `schema push`, `schema restore` and `clickbox dev` now wait until the files are gone. They set `alter_sync = 1` for these statements if the account has 0, and stop before the statement if the account may not change it. Before they add a column or an index, they check the server for old files that it could read, and stop if there are any. After a server restart, ClickHouse no longer reports the files of an index whose deletion was stopped. If you stopped one, follow the recovery guide before you use the name again. `migrate resolve` does not record such a drop or rename until its files are gone. If the name was used before and the table has rows, this check needs `SELECT` on `system.mutations` and `system.parts_columns` for a column, and on `system.mutations`, `system.parts` and `system.data_skipping_indices` for an index.
