---
"clickbox-cli": minor
---

`migrate rebase` works in projects where a migration has waited for a backfill. It refused every rebase from then on. It can now also move a migration that has its own `requires.json`, which keeps waiting for its job. If another migration still waits, `rebase` names the job and says how to continue.
