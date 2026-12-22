---
"clickbox-cli": minor
---

Accept the queries that real incremental materialized views use: expressions, functions, `WITH`, subqueries, joins, `ARRAY JOIN` and window functions, and `CREATE MATERIALIZED VIEW IF NOT EXISTS`. Offline checks follow every table and column a view uses, and refuse a rename or drop that would break it. They also refuse a view whose results ClickHouse cannot write to its `TO` table.
