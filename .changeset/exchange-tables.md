---
"clickbox-cli": minor
---

Accept `EXCHANGE TABLES a AND b` in hand-written migrations, to put a rebuilt table in place of the original. The swap needs approval and an `Atomic` database, and Clickbox tracks the UUIDs of both tables. It is never sent twice: after a lost connection, `migrate resolve` checks which table has which name. `migrate revert` refuses a migration with a swap.

No swap runs while a backfill of the project has started and is not verified. `backfill run` and `backfill resume` now look at the migration history again before their first insert, and stop without sending it if a migration has run or started since they began.

Two overlapping runs of one backfill no longer write rows twice. Before every insert, a run checks that no other run has written that batch or finished the job, and stops if so.
