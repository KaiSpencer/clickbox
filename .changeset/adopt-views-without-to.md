---
"clickbox-cli": minor
---

`migrate adopt` supports materialized views without a `TO` table. Clickbox checks them for drift, including their internal table, and lets queries and ordinary views read them. It never changes or drops them, because that would delete their rows. New views still need a `TO` table.
