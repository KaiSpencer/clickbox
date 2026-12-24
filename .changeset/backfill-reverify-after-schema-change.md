---
"clickbox-cli": minor
---

A backfill can now be verified if its schema changed after every batch was checked but before the job was verified, for example because a migration added a column that the job doesn't use. `status` then says `needs verification` instead of `blocked`, and `backfill reverify` finishes the job without inserting anything. It names the change and stops if the job uses a changed column, or if the view, the destination or anything else in the source changed.

Upgrade the CLI everywhere, including CI, before you use `reverify` on such a job. Earlier versions then report `Inconsistent journal` for this job, and migrations that wait for it stay blocked there.
