---
"clickbox-cli": minor
---

`migrate generate`, `migrate revert`, `migrate adopt` and `clickbox dev` now handle ordinary views.

`generate` replaces a view after the changes it depends on and before the views that read it. This includes views whose files you did not edit, such as one that returns a widened column. To remove a view, pass `--drop-view`.

`adopt` takes over existing views. If a view still returns old types from before a change to its table, `adopt` stops and prints the statements that fix it.
