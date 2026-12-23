---
"clickbox-cli": patch
---

`clickbox bench` no longer counts rows that a sample query filters out in its insert rates. Before, the rates were too high for such a query. They still can be if a materialized view reads from the table.
