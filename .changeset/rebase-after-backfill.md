---
"clickbox-cli": minor
---

`migrate rebase` works in projects where a migration has waited for a backfill. It refused every rebase from then on. It can now also move a migration that has its own `requires.json`, which keeps waiting for its job. If other migrations are still pending, `rebase` names them and links to the steps that keep the order.
