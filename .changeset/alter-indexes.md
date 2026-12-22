---
"clickbox-cli": minor
---

Add, replace and drop indexes on existing tables, in hand-written migrations and with `migrate generate`. `migrate plan` warns that a new index covers only new and merged rows, and that queries may be slower without a dropped one. A skipped `ADD COLUMN IF NOT EXISTS` for a field of a `Nested` column, or with a quoted function name, no longer shows false drift on columns with aggregate states.
