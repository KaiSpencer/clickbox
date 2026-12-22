---
"clickbox-cli": patch
---

Check and adopt materialized views with a named `DEFINER` or `SQL SECURITY NONE`. The offline check failed before, because the embedded ClickHouse has no such user or privilege.
