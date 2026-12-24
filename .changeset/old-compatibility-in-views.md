---
"clickbox-cli": patch
---

`migrate plan` warns if an ordinary view sets `compatibility` to a version before 21.2 in its own `SETTINGS` and reads something that the migration changes. On ClickHouse 26.6 and 26.7, the target gives a wrong answer about the types of such a view before the migration has run. So `plan` said nothing, and only `apply` reported a view with outdated types, after the last statement.
