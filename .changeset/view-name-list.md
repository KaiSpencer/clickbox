---
"clickbox-cli": patch
---

On ClickHouse 26.3, a materialized view with column names but no types, such as `CREATE MATERIALIZED VIEW v TO t (id) AS …`, no longer makes `migrate apply` fail with "Target verification failed". `schema diff` reported the view as changed, although only its stored text differs. Databases in that state are clean after the upgrade, without any other step.
