---
"clickbox-cli": minor
---

Change the codec and comment of an existing column, and the comment of an existing table, in hand-written migrations and with `migrate generate`, `schema accept` and `schema restore`. `migrate check` names a codec or setting that ClickHouse refuses. `migrate generate` can also widen a column whose default is an expression.
