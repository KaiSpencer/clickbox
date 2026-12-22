---
"clickbox-cli": minor
---

Change the query of a materialized view in place with `ALTER TABLE … MODIFY QUERY`, in hand-written migrations and with `migrate generate --preserve-history`, `schema accept` and `schema restore`. The view is no longer dropped, so no insert is missed. Clickbox refuses a new query that returns a column its `TO` table does not have, which ClickHouse accepts and then ignores.
