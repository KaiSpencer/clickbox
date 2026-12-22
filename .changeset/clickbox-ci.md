---
"clickbox-cli": minor
---

Add `clickbox ci`, a report on what a branch does to your ClickHouse schema and queries. It lists broken queries, migrations that a deployed database would refuse, data loss, rewrites, missing backfills and changed types, compared with the commit where the branch started. It needs no database and writes a GitHub job summary.
