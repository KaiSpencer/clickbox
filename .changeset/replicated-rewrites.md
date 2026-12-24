---
"clickbox-cli": minor
---

Change stored rows of replicated tables. `migrate apply` now widens integer columns and runs `MATERIALIZE PROJECTION` and `CLEAR PROJECTION` on replicated tables, and waits until every replica has finished. `migrate resolve` finds out from Keeper what happened after a lost answer. If somebody stopped a projection statement with `KILL MUTATION`, run it by hand and then resolve the attempt. `schema accept --allow-rewrite` records a wider integer type once every replica has changed its stored values.

`schema push` and `schema restore` now also say how many statements ran if the check after creating an ordinary view fails.
