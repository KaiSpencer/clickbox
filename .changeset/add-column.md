---
"clickbox-cli": minor
---

Generate and accept `ADD COLUMN` with the full declaration: `DEFAULT`, `MATERIALIZED`, `ALIAS` and `EPHEMERAL` expressions, comments, codecs, statistics, settings and a TTL. Generated columns are added in an order that lets one use another. Adding a column with a TTL to a table from an earlier migration needs approval, because ClickHouse replaces expired values. `migrate plan` warns when ClickHouse before 26.8 would ignore the statistics or settings of an added column.
