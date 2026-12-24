---
"clickbox-cli": minor
---

`migrate revert` supports migrations that create, replace or drop a dictionary. The earlier definition comes from your migrations. To undo a migration that creates a dictionary, pass `--drop-dictionary <name>`. If a later migration needs what the revert would remove, the error now names that statement, for tables and views too.

`migrate apply` now looks for objects that started to use a dictionary right before it sends `DROP DICTIONARY`, after it recorded the attempt. If it finds one, it sends nothing and records the attempt as failed.
