---
"clickbox-cli": minor
---

Add `clickbox insights`, which ranks your `.sql` files by what they cost in production. It reads the query log of the server in `CLICKBOX_URL` and shows runs, failures, time, rows and bytes read, and peak memory for each file. It changes nothing on the server and needs an account that can read ten columns of `system.query_log`, none of which hold SQL text or parameter values. It counts queries from SQL imports built with `clickbox` and `clickbox-cli` 0.8.0 or later.

It adds up all versions of a file, also old ones that it finds in your local Git history, and compares the cost of one run with the period before. When a changed file first ran in production, it says so. Name a file, as in `clickbox insights queries/report.sql`, to see each version on its own.

It reads the log of one server. `--cluster <name>` adds up the logs of every server of a cluster, and says so when one did not answer.

`--untagged` lists the queries that belong to no file, with their kind, tables and cost, but without SQL text. It needs three more columns of `system.query_log`.

`clickbox insights queries/user.sql --suggest` looks for a skip index that would let one file read less. It tries the index on the sample data of your benchmarks in a temporary ClickHouse server, and prints the line for your schema or the statement for a new migration. It changes nothing on the server, and needs Docker and the grant `SHOW COLUMNS`.
