---
"clickbox-cli": minor
---

Record existing replicated tables and changes made to them by hand. `migrate adopt --apply` and `schema accept` now work in projects with replicated tables, from any server, because all replicas share one history. Both need `SELECT` on `system.zookeeper` and stop, before they write anything, if a replica does not have the current definition of a table. `schema accept` still refuses a column of a replicated table with a new type. `schema push` and `restore`, backfills and rebuilds do not work with these tables yet.

`migrate plan` now also warns about a view that may have missed rows if a pending migration drops or changes that view.
