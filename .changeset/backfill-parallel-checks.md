---
"clickbox-cli": patch
---

Accept a backfill that two runs checked at the same time. Before, two overlapping runs that only verified the same batches, finished the job together or ran `backfill reverify` together left a correct job `blocked`, and a migration that waited for it could not run. An insert that is open, repeated or conflicting still blocks the job.
