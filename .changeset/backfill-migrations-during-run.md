---
"clickbox-cli": patch
---

A backfill is no longer recorded as verified if a migration ran in the meantime. For example, a column that was dropped and added again looks the same, but the copied rows can have other values. The error names the migration. If it has nothing to do with the job, `resume` repeats only the checks and inserts nothing again.
