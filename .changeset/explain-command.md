---
"clickbox-cli": minor
---

`clickbox explain query.sql --params '{"workspaceId":"42"}'` shows how many parts and granules a query would read from each table on the server in `CLICKBOX_URL`, and which indexes apply. It plans the query without running it, and refuses queries whose subqueries ClickHouse would run to plan them.
