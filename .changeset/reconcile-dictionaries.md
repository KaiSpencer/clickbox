---
"clickbox-cli": minor
---

`schema accept`, `schema restore` and `schema push` support dictionaries. `accept` records a changed dictionary in a new migration. `restore` and `push` use `CREATE OR REPLACE DICTIONARY`, so the name always exists, and never send it again after a lost answer. To drop a dictionary, pass `--drop-dictionary <name>`.

They refuse to record or replace a dictionary with inline credentials, or with something else that Clickbox does not support, and never show its definition.
