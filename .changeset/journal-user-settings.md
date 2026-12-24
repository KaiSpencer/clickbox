---
"clickbox-cli": patch
---

Clickbox now reads its whole history, or stops, if the settings of the ClickHouse user cut results short without an error. This concerns `limit`, `offset`, `page`, overflow modes such as `read_overflow_mode = 'break'`, `additional_table_filters`, `additional_result_filter`, `filter`, the query cache and a few others.

Before, with `limit` set for the user or its settings profile and a history with more rows than that, `migrate apply` could send a statement again that was already applied. An `INSERT` then stored its rows twice. `migrate resolve` could record an attempt as verified that the server had refused. The default settings of ClickHouse are not affected.

Clickbox changes such a setting for its own reads where it has to. If the server does not allow that, the command stops before it sends or records anything, and names the setting to correct. Rebuilds and backfills now also handle `page`, and stop if the user has a `filter`.
