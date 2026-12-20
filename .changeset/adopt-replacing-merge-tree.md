---
"clickbox-cli": patch
---

`migrate adopt` now adopts `ReplacingMergeTree` tables, with or without a version column, including Cloud's `SharedReplacingMergeTree`. Migrations could already create these tables, but adoption refused them. When a table has non-default `SETTINGS` or a table comment, adoption now names that table in the error instead of the baseline file.
