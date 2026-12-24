---
"clickbox-cli": patch
---

`clickbox check --compare live` now reports a dictionary that `schema/` no longer has, and a table that a migration renamed before `schema/` dropped it. It also works in projects with several thousand tables, where it stopped with `Cannot inspect live metadata`.
