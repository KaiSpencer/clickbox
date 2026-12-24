---
"clickbox-cli": patch
---

Read `enable_global_with_statement` in the `SETTINGS` of an ordinary view correctly if a setting without a value comes before it, as in `SETTINGS join_use_nulls, enable_global_with_statement = 0`. Clickbox did not see it there. So `migrate plan` could refuse a migration although the view was fine, or say nothing about a view that keeps outdated types.
