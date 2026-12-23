---
"clickbox-cli": minor
---

Add `clickbox ci`, a report on what a branch does to your ClickHouse schema and queries. It lists broken queries, migrations that a deployed database would refuse, data loss, rewrites, missing backfills and changed types, compared with the commit where the branch started. It needs no database. `clickbox ci init` writes a GitHub workflow that keeps one comment on each pull request up to date, together with your benchmarks. It replaces the workflow of `clickbox bench init --github`.
