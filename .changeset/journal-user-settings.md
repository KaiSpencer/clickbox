---
"clickbox-cli": patch
---

Clickbox now reads its whole history even if the settings of the ClickHouse user cut results short without an error. This concerns `limit`, `offset`, `page`, overflow modes such as `read_overflow_mode = 'break'`, `additional_table_filters`, `additional_result_filter` and a few others that hide rows.

Before, with `limit` set for the user or its settings profile and a history with more rows than that, `migrate apply` could send a statement again that was already applied. An `INSERT` then stored its rows twice. `migrate resolve` could record an attempt as verified that the server had refused. The default settings of ClickHouse are not affected.

If the server does not let Clickbox change such a setting, the command now stops before it sends or records anything, and names the setting to correct.
