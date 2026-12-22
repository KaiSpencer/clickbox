---
"clickbox-cli": minor
---

Support materialized views with `REFRESH … APPEND TO`, which add rows to a table on a schedule. Migrations can create and drop them, and change their schedule or query in place with `MODIFY REFRESH` and `MODIFY QUERY`. `migrate generate` creates them `EMPTY`, and creating one without `EMPTY` needs approval because ClickHouse runs its query at once. Clickbox refuses `DEPENDS ON` with a view that your migrations do not manage, which ClickHouse accepts and then never refreshes.
