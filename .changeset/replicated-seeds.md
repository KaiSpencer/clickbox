---
"clickbox-cli": minor
---

Insert seed rows in projects with replicated tables. `migrate apply` now sends `INSERT … VALUES` there and waits until every replica has the rows, also those that managed views write to other tables. A second seed with the same rows writes them again, although ClickHouse leaves out repeated inserts into replicated tables by default. After a lost answer, `migrate resolve` on the server that ran the statement can prove it. Once a migration has such a statement, every person and CI job that runs `migrate` on the project needs this version. Clickbox 0.12 stops with an error and sends nothing.
