---
"clickbox-cli": minor
---

`migrate adopt`, `schema accept`, `schema restore` and `schema push` support materialized views with `REFRESH` and without `APPEND`. Adopt such a view together with the table that it replaces. `restore` and `push` drop the view before they change its table, then create it again. When you accept a view that was dropped by hand, `accept` records the identity of its table, so later replacements are reported again.
