---
"clickbox-cli": minor
---

Accept `EXCHANGE TABLES a AND b` in hand-written migrations, to put a rebuilt table in place of the original. The swap needs approval and an `Atomic` database, and Clickbox tracks the UUIDs of both tables. It is never sent twice: after a lost connection, `migrate resolve` checks which table has which name. `migrate revert` refuses a migration with a swap.
