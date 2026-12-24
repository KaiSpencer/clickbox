---
"clickbox-cli": patch
---

Clickbox now gets complete answers from the server, or stops, if the settings of the ClickHouse user cut results short without an error. This concerns `limit`, `offset`, `page`, overflow modes such as `read_overflow_mode = 'break'`, `additional_table_filters`, `additional_result_filter`, `filter`, the query cache and a few others.

Before, with `limit` set for the user or its settings profile and a history with more rows than that, `migrate apply` could send a statement again that was already applied. An `INSERT` then stored its rows twice. `migrate resolve` could record an attempt as verified that the server had refused. `migrate plan` could also miss a view that a change breaks. The default settings of ClickHouse are not affected.

Clickbox now sends the default of these settings with everything it reads. Your migration statements keep the settings of your user, and a `SETTINGS` clause in a query still wins.

**Accounts with a locked setting:** if the server does not let the account change one of these settings and it has another value than the default, such as `limit = 1000`, commands that read from the server now stop. The error names the setting and the value to set for the account or in its settings profile. A setting that is locked at its default is fine.

If the user has a `filter`, which cannot be turned off, commands that read the migration history stop. Rebuilds and backfills now also handle `page`.
