---
"clickbox-cli": patch
---

`schema accept`, `schema restore` and `schema push` now name the table or view whose live definition or generated change falls outside the supported subset, instead of an internal `migration.sql#00000001` path.
