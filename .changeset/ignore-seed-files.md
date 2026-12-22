---
"clickbox-cli": patch
---

Commands that search a project for queries, such as `clickbox check`, now skip the `seed/` directory next to `migrations/`, because its files are sample data. If you keep application queries in a directory with that name, move them.
