---
"clickbox-cli": minor
---

`migrate generate --drop-view` can drop a materialized view without a `TO` table. This deletes its rows, so `migrate plan` says how many rows and bytes each view has, and the approval covers exactly that view and its internal table. It refuses this in a self-hosted `Replicated` database, where other replicas can hold other rows. If someone dropped the view already, `migrate apply` and `schema accept --drop-view` can record that, but only if its internal table is gone too.
