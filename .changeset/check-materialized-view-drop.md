---
"clickbox-cli": patch
---

`migrate apply` checks a materialized view again right before it sends `DROP VIEW`. If someone has put another view under that name in the meantime, it stops and does not delete it.

`migrate resolve` no longer records a dropped table or materialized view as gone when a row policy only hides it from the account.
