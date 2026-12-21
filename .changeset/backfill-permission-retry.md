---
"clickbox-cli": patch
---

A backfill batch that ClickHouse rejects because the account lacks a grant on the destination no longer blocks the job as an unknown outcome. ClickBox records the batch as failed, names the missing grant, and runs that batch again on the next `backfill run` or `backfill resume`, as `migrate apply` already does for a rejected migration.
