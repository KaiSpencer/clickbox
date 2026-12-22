---
"clickbox": minor
"clickbox-cli": minor
---

Queries, commands and bulk inserts from `.sql` imports now send a query ID that starts with `clickbox-` and a hash of the file's text, so you can find a file's queries in `system.query_log`. The ID contains no path or parameter values, needs no extra permission and leaves `log_comment` alone. Upgrade both packages and rebuild your bundle to get it.
