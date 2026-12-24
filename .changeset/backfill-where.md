---
"clickbox-cli": minor
---

`backfill create` now supports views with a `WHERE` that compares columns with fixed values, such as `status IN ('paid', 'sent') AND amount > 0`. It refuses filters that could find other rows later or with other settings, such as `ts > now()`, and says why.

Such a job stops if its files and the definition of the view no longer have the same filter.

Upgrade the CLI everywhere before you commit such a job. Earlier versions refuse it with `Invalid version 2 backfill.json`.
