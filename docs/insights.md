# Production query costs

`clickbox insights` shows which of your `.sql` files cost the most on a running server. It reads the server's query log, matches the queries to your files, ranks them and compares them with the period before. The command needs `clickbox-cli` 0.9.0 or later.

```sh
CLICKBOX_URL=https://insights:password@db.example.com:8443/app npx clickbox insights
```

```text
db.example.com:8443, database app, last 7d, by total time

File                        Runs  Failed    Total       p95   Rows       Read  Peak memory      Time per run vs previous 7d
queries/daily_report.sql     168       2  14m 21s  ≤ 9.8 s  41.2B    612 GiB      3.1 GiB  +38% (new version 3 days ago)
queries/events.sql        91,204       0    9m 7s    14 ms   747M   21.9 GiB     18.4 MiB                           same
queries/search.sql         2,310      11     3m 2s   240 ms   5.1B   96.7 GiB      212 MiB                           -21%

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

## Look at one file

Every edit to a file makes a new version of its query. Name the file to see what each version cost:

```sh
npx clickbox insights queries/daily_report.sql
```

```text
db.example.com:8443, database app, last 7d

queries/daily_report.sql
Version                               First seen  Runs  Failed    Total    p95   Rows       Read  Peak memory
5f0c1d9a7be24e13 (current)  2026-12-19 09:12 UTC    72       2   7m 54s  9.8 s  17.7B    263 GiB      3.1 GiB
c84b2e6f0a9d7715            2026-12-08 18:00 UTC    96       0   6m 27s    6 s  23.5B    350 GiB      2.2 GiB
Failed: 0 before running, 2 while running.
Time per run vs previous 7d: +38% (new version 3 days ago)

Read from one server, ch-1 (ClickHouse 26.8.68.13). Each server keeps its own log, so queries that ran on others are not included.
```

**First seen** is the version's first run in the days that the command read, which can be later than its first run ever. A file's old name works too, and so does the name of a deleted file. If several files had an old name, you see all of them. The name of a file that exists always means that file, not one that had the name before.

## See what is behind the untagged queries

**Untagged** in the summary covers every query that belongs to no file. `--untagged` lists them, the most expensive first:

```sh
npx clickbox insights --untagged
```

```text
db.example.com:8443, database app, last 7d, by total time

Untagged query        Kind    Tables                                   Runs  Failed   Total    p95   Rows      Read  Peak memory  Time per run vs previous 7d
14119908976535689857  Select  customers, invoices, orders and 1 more    336       0  6m 12s  1.9 s  11.8B  88.1 GiB      1.4 GiB                         +22%
9220443455821164072   Insert  crm.contacts, numbers()                 1,536       3  1m 41s  95 ms   3.1M  96.4 MiB     22.7 MiB                         same

Untagged: 1,872 queries, 23% of the query time in this database.

Read from one server, ch-1 (ClickHouse 26.8.68.13). Each server keeps its own log, so queries that ran on others are not included.
```

This needs three more columns. Without `--untagged`, the command does not read them:

```sql
GRANT SELECT(query_kind, tables, normalized_query_hash)
  ON system.query_log TO insights;
```

- **Untagged query** is a hash that ClickHouse makes of the query without its values, `normalized_query_hash`. It stays the same when only a value changes. Still, one query can have several hashes, for example with `IN (1)` and `IN (1, 2, 3)`, or with `5` and `-5`.
- **Tables** shows three names, and tables of other databases with the name of their database. The JSON output has up to 100 for each server, always with the database. A name with `()` is a table function. Temporary tables, the inner tables of views and `system.one` are left out.
- Queries that failed before they ran often have no tables, and some have no kind.
- The command's own queries are in the list too.
- Each server returns its 10,000 most expensive queries. A note says when there were more. With `--cluster`, these queries are then not compared with the period before.

The list has no SQL text. To see it, take the hash to an account that may read the `query` and `user` columns:

```sql
SELECT event_time, user, normalizeQuery(query) AS text
FROM system.query_log
WHERE event_date >= today() - 7
  AND normalized_query_hash = 14119908976535689857
ORDER BY event_time DESC
LIMIT 1
```

> [!WARNING]
> The result can hold customer data. `normalizeQuery` replaces values with `?`, but not names, such as an alias or a table that is named after a customer. With `query` itself, you see all values.

If you used `--cluster`, the query may have run on another server. Read `clusterAllReplicas('default', system.query_log)` instead, with your cluster's name.

## Try an index for a query

`--suggest` looks for a [skip index](https://clickhouse.com/docs/optimize/skipping-indexes) that would let one file read less:

```sh
npx clickbox insights queries/user.sql --suggest
```

```text
Suggestion: An index on users.email made this query read fewer rows on your sample data.

To add it, put this line in the columns of users in schema/. Then run `npx clickbox migrate generate users_email_index migrations`.
  INDEX email_bloom email TYPE bloom_filter GRANULARITY 1

Trial, without → with the index:
Benchmark               Values                              Granules           Rows read          Time
User                    email = "u123@example.com"           120 → 4  1,000,000 → 36,160  14 ms → 2 ms
Recent (another query)  from = "2026-01-05 00:00:00"  index not used   800,000 → 800,000   3 ms → 3 ms
Inserts: 6.1M → 5.4M rows a second. Storage: 28.4 MiB → 29.3 MiB.
```

Clickbox answers in three steps, and stops as soon as it can tell that an index would not help, or that it cannot judge the query:

1. **The log** has to show at least 20 runs of the file's current version, which read at least half of the table on average.
2. **The query** has to read one `MergeTree` table and compare a column with a value: with `=`, `IN` or `has()`, or with a range such as `>=`.
3. **A trial** runs your [benchmarks](benchmarks.md) with and without the index, in a temporary ClickHouse server on your machine. Both sides have the keys, partitions and indexes that your table has already. Clickbox suggests the index only if the query plan shows that it skipped data on top of those, the query returned the same rows, it read clearly fewer rows (the [threshold](benchmarks.md) of `clickbox bench`, 25% by default), and it did not get slower. It counts as slower if its median time went up by 5 ms or more, or by less while at least 7 in 10 runs took longer with the index. Clickbox tries up to three indexes, one at a time.

You need Docker, a benchmark that runs the file and compares its results, and sample data with at least ten granules for the table, which is 81,920 rows unless you set `index_granularity`. The account needs one more grant, `SHOW COLUMNS`. With it, the account sees the definitions and sizes of all tables in the database, but not their rows. A definition can hold comments and default values, so check that they are not private:

```sql
GRANT SHOW COLUMNS ON app.* TO insights;
```

> [!WARNING]
> `--suggest` runs your benchmark files, which are code, so only use it in projects you trust. They do not get `CLICKBOX_URL`.

Clickbox changes nothing. It does not add the index to the server, write a migration, or run your query on the server.

**Add the index with a migration.** An index that you add on the server by hand is [drift](drift.md). With a `schema/` directory, add the line to the table and run `migrate generate`. The directory has to match your migrations first, so that the new one holds only the index. Without one, Clickbox prints the statement for a new migration.

**Stored rows.** A new index covers only rows that are inserted or merged later. Clickbox does not accept `MATERIALIZE INDEX` [in a migration](migration-reference.md#indexes), because it reads the whole table. You can run it yourself once the migration is applied. It does not change the table's definition, so it causes no drift.

Keep these limits in mind:

- **Your sample data decides the result.** An index depends on how the values are spread over the sorting key, and on which value the benchmark asks for. The output names the sample files and the values. On the server, the same index can do better or worse, which you can [check there](#check-the-index-on-your-server). For other values, a key or an index that the table has can already do the work, so give your benchmark typical ones.
- **Half of the table** is a threshold that Clickbox chose, not one from ClickHouse, and a table with fewer than ten granules (81,920 rows, unless you set `index_granularity`) never gets a suggestion.
- The size of the table is from today and the runs are from the whole period. For a table that grows fast, the share comes out too low.
- If the keys, indexes, projections, `index_granularity`, columns or column types of the table on the server differ from your project, Clickbox does not try anything.
- Other queries, inserts and storage can get worse, and a query whose result depends on the order of the rows can return different ones. The trial shows this for all your benchmarks, not only those of this file. Insert speed varies between runs, so treat small differences with care.

### Check the index on your server

From version 26.8, ClickHouse can estimate what an index would skip in your real data, without adding it. Clickbox does not do this for you, because it reads your table. Run these statements in one `clickhouse-client` session, with your table, your query and typical values:

```sql
SET max_execution_time = 10, max_rows_to_read = 100000000,
    max_bytes_to_read = 10000000000, max_threads = 2, readonly = 1;

CREATE HYPOTHETICAL INDEX email_bloom ON users (email)
TYPE bloom_filter GRANULARITY 1;

EXPLAIN WHATIF
SELECT count() FROM users WHERE email = 'u123@example.com';
```

[`CREATE HYPOTHETICAL INDEX`](https://clickhouse.com/docs/reference/statements/hypothetical-index) stores nothing in the table. The index exists only in this session. The account needs `SELECT` and `SHOW COLUMNS` on the table.

> [!WARNING]
> [`EXPLAIN WHATIF`](https://clickhouse.com/docs/reference/statements/explain#explain-whatif) reads the indexed column, up to all of it. ClickHouse also writes the statement to its query log, with your values.

**Read the answer.** `skip_ratio` is the share of granules that the index would skip, at best. It counts only next to `source: empirical`, which means that ClickHouse measured it. With any other source it can say `100.0%` without a measurement, for example because `max_rows_to_read` is too low. The answer says nothing about time, inserts, storage or other queries.

**Stop it.** If the client disconnects, ClickHouse can go on until the time limit. To stop it earlier, run this in another session of the same account, with the query id that `clickhouse-client` printed when the run started. It needs `SELECT` on `system.processes`, which also lists the ids of running queries:

```sql
KILL QUERY WHERE query_id = '<query id>' SYNC;
```

If the run has already ended, ClickHouse returns nothing or `NOTHING_TO_KILL`.

## Read every server of a cluster

Each server keeps its own query log. Without an option, the command reads the one that answers. With `--cluster` it adds up the logs of all of them, including every replica:

```sh
npx clickbox insights --cluster default
```

`SELECT DISTINCT cluster FROM system.clusters` lists the names. On ClickHouse Cloud, the name is `default`.

The account needs one more grant. It and the grants from [before you start](#before-you-start) have to exist on every server of the cluster:

```sql
GRANT READ ON REMOTE TO insights;
```

- **One server that does not answer** does not stop the others. The command then reads the log a second time without it, says that a server is missing, and shows no comparison and no new versions. An account with `readonly=1` cannot leave out a server, so it gets an error.
- **A server with a shorter log** than the period and the one before means no comparison and no new versions either. The same goes for a server where logging is off for this account, or limited to a sample or to slow or failed queries. A note gives the reason. The command checks this account's settings on every server. If it cannot, because the account may not reset its own logging settings for this statement, it says so and compares nothing.
- **Clocks differ**, so two versions that first ran within a minute of each other are not put in order. If only those two ran, there is no new version.
- **p95** is the highest of the servers, with a `≤` in front.
- Each server counts once, even if the cluster lists it twice.
- The [limits](#load-on-the-server) of 20 seconds, 1 GB and two threads apply to each server, not to all of them together.

## Options

| Option | Effect |
| --- | --- |
| `--since <period>` | How far back to look, in hours or days, such as `12h` or `30d`. The default is `7d` and the maximum is `366d`. |
| `--by <cost>` | Rank by `time` (total time, the default), `rows` (total rows read), `bytes` (total bytes read) or `memory` (highest peak of one run) |
| `--limit <n>` | List this many queries. The default is 20 and the maximum is 9999. Has no effect when you name a file. |
| `--cluster <name>` | Read the logs of [every server of a cluster](#read-every-server-of-a-cluster) |
| `--untagged` | List the [queries that belong to no file](#see-what-is-behind-the-untagged-queries). Cannot be used with a file name. |
| `--suggest` | [Try an index](#try-an-index-for-a-query) for the file you name. Runs your benchmarks and needs Docker. Cannot be used with `--cluster`. |
| `-p`, `--project` | Use a specific `tsconfig.json` or the one in a directory |
| `--json` | Print one [JSON document](cli.md#insights) to stdout |

## Read the result

- Each line adds up all versions of a file that ran in the period.
- **Total** is the time ClickHouse spent on all runs together, and **p95** is the time that 95% of runs stayed under. Neither includes the network or your application. ClickHouse estimates p95, so it is approximate. With `≤`, several versions ran, or one ran on several servers, and this is the highest p95 among them, rounded up. The p95 of all runs together is not higher, apart from that estimate.
- **Failed** counts runs that ended in an error, including those that ClickHouse refused to start. They are part of **Runs** and the totals.
- **`(deleted)`** marks a file that is only in your Git history.
- **`(not in your checkout's history)`** marks a query whose text Clickbox did not find, and shows its version instead of a file name. Pull, or check out the branch that you deploy from. The query can also belong to another project that uses the same database, or to a version that was never committed.
- **Untagged** covers everything else in the same database: other applications, dashboards, migrations, queries without a SQL import, and SQL imports built before 0.8.0. [`--untagged`](#see-what-is-behind-the-untagged-queries) lists them.
- Files with the same text share one line. So do files that had the same text in the past, for the runs of that version. The command names all of them, because the log does not show which one ran.

The totals can be lower than what your application really did. The command says so when it can tell:

- The server may delete old log entries before the period you asked for.
- `log_queries_probability`, `log_queries_min_query_duration_ms` and similar settings keep queries out of the log. The command sees these settings for its own account only, so your application's account can differ. ClickHouse does not tell how large a sample is, only that there may be one. With a sample, there are no new versions, and no comparison of peak memory. Other comparisons are still fair, because they are about the cost of one run.
- Each server keeps its own log. On a cluster or a ClickHouse Cloud service with several replicas, you see the one that answered, unless you use [`--cluster`](#read-every-server-of-a-cluster).

New queries reach the log within a few seconds.

## Changes over time

The last column compares the cost of one run with the period of the same length before. It follows `--by`: time, rows or bytes per run, or the highest peak memory. More traffic alone does not change the first three. Changes under 10% show as `same`.

There is no comparison:

- For a file with fewer than 20 runs in either period. The column says `too few runs`.
- For a file whose cost went up from zero, such as one that read no rows before. The column says `was 0`.
- When the log does not go back to the start of the previous period. The command looks at the oldest entry in the log, not at how long the server is set to keep entries.
- When reading both periods needs more time, memory or rows than allowed. The command then reads only the current period.

When the whole comparison is missing, a note gives the reason, and the other numbers are still shown.

**New version** shows when a changed file first ran in production. It appears only when the log shows that another version ran before, and your Git history shows that this version is the newer one. A rollback to an earlier version is not new. There is no date when the Git history is incomplete, such as in a shallow clone, when the log can miss earlier runs, or when the command read only the current period. There is also none when the history has a version both before and after the other, for example after a revert.

With several servers, all of this is about the one that answered, unless you use [`--cluster`](#read-every-server-of-a-cluster). If its log is shorter than the others', you get no comparison from it, even if another server could give one. If your load balancer picks a different server next time, the numbers change too.

## How old versions are found

The command searches the local Git history of the branch that you have checked out, and follows renames. It does not look at other branches, so run it where you deploy from. A merged or squashed branch counts as one change: you see the version that was merged, not the steps before it. A path means one file, even if you deleted it and later wrote a different query there. The command only names files that your project includes, with their versions from before they moved there. It never downloads anything, and it runs no programs from your Git configuration.

Some versions can stay unknown. A note says so whenever the history is incomplete:

- A shallow or partial clone does not have every version. In GitHub Actions, use `fetch-depth: 0` with `actions/checkout`.
- The search takes at most ten seconds and reads at most 50,000 versions, newest first. This only affects very large repositories.
- SQL files over 1 MB are skipped.

Without Git, or outside a repository, only the current versions have a name. Everything else works.

## Load on the server

One `SELECT` reads the log of each server, twice with `--untagged`, limited to 20 seconds, two threads and 1 GB of memory. It reads only the days in the period and the one before, and with `--cluster` up to two days more. If that is too much, a second `SELECT` reads the period alone. When the account does not accept a time limit, the first one may still be running then, and a note says so. ClickHouse settings, `log_level` and `compression_response` in the `CLICKBOX_URL` parameters are ignored.

Small statements before or after it, which read only settings or the definition of a table, or check which columns the account can read, run without limits from the command.

If the account does not accept these limits, ClickHouse refuses the statement before it runs. The command then reads which values the account allows from `system.settings` and tries again with limits that fit. An account with `readonly=1` accepts none, so only its own limits apply. The command tells you which of these limits were missing, and when the account's own limits could have cut the result short. Use `readonly=2` or a [settings profile](https://clickhouse.com/docs/operations/settings/settings-profiles) to keep the limits.

## Sharing the output

The output has no SQL text or parameter values from the log, and no account names or passwords. With `--untagged`, it also names tables, including those of other databases. It always names the server's address and host, the database, the cluster and its servers if you use `--cluster`, and your files. File names can come from your Git history, including deleted files. With `--suggest`, it also has a statement for the index, the names of your benchmarks, their parameter values and the names of your sample files. Those values come from your benchmark files, not from the log, and can be private too. Check all of this before you paste the output into a ticket or post it publicly.
