---
"clickbox-cli": minor
---

`migrate adopt` supports materialized views without a `TO` table. Clickbox checks them for drift, including their internal table, and lets queries and ordinary views read them. It stops if another table took the place of the internal one, because ClickHouse can then no longer use the view. It never changes or drops them, because that would delete their rows, and it cannot create them in another database yet. New views still need a `TO` table.
