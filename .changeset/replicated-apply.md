---
"clickbox-cli": minor
---

Apply migrations with replicated tables, in a `Replicated` database on servers that you run yourself. `migrate apply` creates, changes, renames and drops them, together with views and dictionaries, and all replicas share one migration history. It reports an `ALTER` as done only when every replica has the change, which needs `SELECT` on `system.zookeeper`. After a lost answer, `migrate resolve` finds out from Keeper what happened. Seeds, changes that rewrite rows, backfills, rebuilds, `migrate adopt --apply` and `schema push`, `accept` and `restore` do not work with these tables yet.
