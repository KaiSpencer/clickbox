---
"clickbox-cli": patch
---

You can upgrade in the middle of a rebuild. A copy that Clickbox 0.9.0 has started, paused or verified continues where it was.

There is one exception. If the table has more than 10 million rows and no partitions, and ClickHouse has not merged away rows that you deleted with `DELETE FROM`, `rebuild status` can ask you to run `rebuild restart`. The table keeps all its rows.
