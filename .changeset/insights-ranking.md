---
"clickbox-cli": minor
---

Add `clickbox insights`, which ranks your `.sql` files by what they cost in production. It reads the query log of the server in `CLICKBOX_URL` and shows runs, failures, time, rows and bytes read, and peak memory for each file. It changes nothing on the server and needs an account that can read ten columns of `system.query_log`, none of which hold SQL text or parameter values. It counts queries from SQL imports built with `clickbox` and `clickbox-cli` 0.8.0 or later.
