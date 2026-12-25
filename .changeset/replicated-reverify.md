---
"clickbox-cli": minor
---

`backfill reverify` and migrations that wait for a backfill now work in projects with replicated tables. Right before such a migration runs, Clickbox waits until every replica has all rows of the backfill, also those that views wrote. A seed now waits for the tables that views on its target join, because a server that lags would leave out rows of the view without an error.
