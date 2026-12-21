---
"clickbox-cli": patch
---

Record a failed attempt when ClickHouse rejects a CREATE and nothing was created, so the migration can be corrected and applied again. `migrate resolve` clears earlier blocked attempts from the query log.
