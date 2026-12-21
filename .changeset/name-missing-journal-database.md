---
"clickbox-cli": patch
---

`migrate apply` now names the missing database when the `journal` setting in `clickbox.config.ts` points to a database that does not exist. Previously it reported a failed ClickHouse request and suggested checking credentials. Create the journal database before the first apply. Clickbox still creates only the default `clickbox` database.
