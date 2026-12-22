# Production query costs

`clickbox insights` shows which of your `.sql` files cost the most on a running server. It reads the server's query log, matches the queries to your files and ranks them. The command needs `clickbox-cli` 0.9.0 or later.

```sh
CLICKBOX_URL=https://insights:password@db.example.com:8443/app npx clickbox insights
```

```text
db.example.com:8443, database app, last 7d, by total time

File                          Runs  Failed    Total     p95   Rows      Read  Peak memory
queries/daily_report.sql       168       2  14m 21s   9.8 s  41.2B  612.4 GiB      3.1 GiB
queries/events.sql          91,204       0   9m 7s    14 ms   747M   21.9 GiB     18.4 MiB
queries/search.sql           2,310      11   3m 2s   240 ms   5.1B   96.7 GiB      212 MiB

Untagged: 1,872 queries, 23% of the query time in this database.
No runs logged for 4 files of this project.

Read from one server, ch-1 (ClickHouse 26.8.68.13). Each server keeps its own log, so queries that ran on others are not included.
```

It changes nothing on the server, and it does not run your queries.

## Before you start

**Your application has to tag its queries.** [Typed SQL imports](imports.md) do this from `clickbox` and `clickbox-cli` 0.8.0. Upgrade both, rebuild your bundle if you have one, and deploy. Queries that ran before then cannot be matched. See [how the tag works](clients.md#find-a-files-queries-in-the-query-log).

**The account has to read the query log.** Create one for this purpose and grant it only the columns that the command reads:

```sql
CREATE USER insights IDENTIFIED BY '…';
GRANT SELECT(event_date, event_time, type, is_initial_query, query_id,
  current_database, query_duration_ms, read_rows, read_bytes, memory_usage)
  ON system.query_log TO insights;
```

It needs no access to your tables. `CLICKBOX_URL` must name the database that your application connects to, because the command only counts queries from that database.

> [!WARNING]
> Do not grant `SELECT` on the whole of `system.query_log` without need. The log keeps the text of every query on the server, including parameter values such as customer names.

## Options

| Option | Effect |
| --- | --- |
| `--since <period>` | How far back to look, in hours or days, such as `12h` or `30d`. The default is `7d` and the maximum is `366d`. |
| `--by <cost>` | Rank by `time` (total time, the default), `rows` (total rows read), `bytes` (total bytes read) or `memory` (highest peak of one run) |
| `--limit <n>` | List this many queries. The default is 20. |
| `-p`, `--project` | Use a specific `tsconfig.json` or the one in a directory |
| `--json` | Print one [JSON document](cli.md#insights) to stdout |

## Read the result

- **Total** is the time ClickHouse spent on all runs together, and **p95** is the time that 95% of runs stayed under. Neither includes the network or your application.
- **Failed** counts runs that ended in an error, including those that ClickHouse refused to start. They are part of **Runs** and the totals.
- **`unknown version`** is a query from a file that is not in your working tree. Every edit to a file makes a new version, so this is often the deployed one. Check out the deployed commit to see its name.
- **Untagged** covers everything else in the same database: other applications, dashboards, migrations, queries without a SQL import, and SQL imports built before 0.8.0.
- Files with the same text share one line.

The totals can be lower than what your application really did. The command says so when it can tell:

- The server may delete old log entries before the period you asked for.
- `log_queries_probability`, `log_queries_min_query_duration_ms` and similar settings keep queries out of the log. The command sees these settings for its own account only, so your application's account can differ.
- Each server keeps its own log. On a cluster or a ClickHouse Cloud service with several replicas, you see the one that answered.

New queries reach the log within a few seconds.

## Load on the server

One `SELECT` reads the log, limited to 20 seconds, two threads and 1 GB of memory. It reads only the days in the period. ClickHouse settings, `log_level` and `compression_response` in the `CLICKBOX_URL` parameters are ignored.

If the account does not accept these limits, ClickHouse refuses the statement before it runs. The command then reads which values the account allows from `system.settings` and tries again with limits that fit. An account with `readonly=1` accepts none, so only its own limits apply. The command tells you when the log was read without its limit on time or memory, and when the account's own limits could have cut the result short. Use `readonly=2` or a [settings profile](https://clickhouse.com/docs/operations/settings/settings-profiles) to keep the limits.

## Sharing the output

The output has no SQL text, parameter values, account names or passwords. It does name the server's address and host, the database and your files, so check that before you post it publicly.
