---
"clickbox-cli": minor
---

Run backfills in projects with replicated tables. `backfill create`, `run`, `resume`, `pause` and `resolve` now work there. Any server can run them, but only the server that got a batch can `resolve` it. Before every batch and every check, Clickbox waits until all replicas have all rows and no unfinished mutation, because a server that lags would copy fewer rows without an error. `reverify` and migrations that wait for a backfill do not work with replicated tables yet.
