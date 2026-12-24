---
"clickbox-cli": patch
---

A backfill is no longer recorded as verified if a migration on its source, destination or view ran during the run, or has not finished. For example, a column that was dropped and added again looks the same, but the copied rows can have other values. The error says what to compare. `resume` then repeats only the last check and inserts nothing again. If the migration changed the schema, restore the earlier one first.
