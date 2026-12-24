---
"clickbox-cli": patch
---

A backfill is no longer recorded as verified if a migration on its source, destination or view started during the run and left the tables looking the same, for example by dropping a column and adding it again. The copied rows could then have other values than the source. `resume` repeats only the last check and inserts nothing again.
