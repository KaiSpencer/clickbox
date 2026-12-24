---
"clickbox-cli": patch
---

You can upgrade in the middle of a rebuild. A copy that Clickbox 0.9.0 has started, paused or verified continues where it was.

In rare cases `rebuild status` asks you to run `rebuild restart` instead. The table keeps all its rows. This can happen if:

- the table has more than 10 million rows and no partitions, and ClickHouse has not merged away rows that you deleted with `DELETE FROM`,
- the partition key depends on the time zone of the server, for example `toYYYYMM(ts)` with a `DateTime` that has no time zone of its own, and that time zone has changed since the rows were written, or
- the table has partitions and a column of its own named `_partition_value`.
