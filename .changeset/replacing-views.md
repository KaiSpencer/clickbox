---
"clickbox-cli": patch
---

Protect managed tables that an unmanaged view with `REFRESH` and without `APPEND` replaces. ClickHouse can undo a change to such a table without an error, so `migrate plan` and `migrate apply` now refuse it and name the view. `schema diff` names the view after a refresh, and `schema accept` asks you to drop it first. `migrate adopt` refuses such a table without its view, and skips the temporary tables of refreshable views instead of stopping on them.
