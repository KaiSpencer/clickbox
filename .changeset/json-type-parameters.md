---
"clickbox-cli": minor
---

Accept `JSON` columns with parameters in migrations and adoption, such as `JSON(max_dynamic_paths = 8, user.id UInt64, SKIP debug)`. Changing the parameters of an existing column is refused, because ClickHouse can delete stored values or leave the column unreadable. Queries cannot return such a column as a whole yet. Select its paths instead.
