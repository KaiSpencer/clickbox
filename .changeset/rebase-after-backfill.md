---
"clickbox-cli": minor
---

`migrate rebase` works in projects where a migration has waited for a backfill. It refused every rebase from then on. A migration that has its own `requires.json` still has to be moved by hand, and `rebase` links to the steps. If other migrations are still pending, `rebase` names them and links to the steps that keep the order.
