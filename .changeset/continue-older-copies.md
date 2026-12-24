---
"clickbox-cli": patch
---

You can upgrade in the middle of a rebuild. A copy that Clickbox 0.9.0 has started, paused or verified continues where it was.

There are two exceptions, in which `rebuild status` can ask you to run `rebuild restart`. The table keeps all its rows.

- The table has more than 10 million rows and no partitions, and ClickHouse has not merged away rows that you deleted with `DELETE FROM`.
- The partition key depends on the time zone of the server, for example `toYYYYMM(ts)` with a `DateTime` that has no time zone of its own, and that time zone has changed since the rows were written.
