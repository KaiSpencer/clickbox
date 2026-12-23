---
"clickbox-cli": patch
---

`clickbox bench` reports how many fixture rows the tables hold after loading. Before, the number was too high when a sample query filtered its rows or when a materialized view wrote rows to another table.

When ClickHouse refuses a statement, `clickbox bench` now prints the error once instead of twice.
