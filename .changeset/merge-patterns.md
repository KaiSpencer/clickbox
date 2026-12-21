---
"clickbox-cli": patch
---

Stop a migration that drops, renames or changes a table when a view reads it through `merge()` with an empty database name, or when a view or `Merge` table matches it with a pattern that JavaScript reads differently from ClickHouse, such as `[[:digit:]]`.
