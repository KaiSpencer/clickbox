---
"clickbox-cli": patch
---

`clickbox dev` no longer runs a change from `schema/` in place if merges could then change or delete your local rows. Before, a new number column in a `SummingMergeTree` table deleted older rows whose numbers were all 0. A new column now needs a reset, unless the table uses `MergeTree` or `ReplacingMergeTree`. A new or dropped projection needs one, unless the table uses `MergeTree`. A table whose `TTL` has a `GROUP BY` always needs one for these changes.
