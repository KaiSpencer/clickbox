---
"clickbox-cli": patch
---

Compare live and recorded definitions by structure. Setting order, `AggregateFunction` state versions, inferred view column types and local database names after `JOIN` no longer appear as drift between ClickHouse versions. An explicit `auto_statistics_types = ''` or `default_compression_codec = 'LZ4'` on a live table is now reported instead of ignored.
