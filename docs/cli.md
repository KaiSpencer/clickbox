# CLI reference

Install `clickbox-cli` as a development dependency and run it with `npx clickbox`. It needs Node.js 24 or later.

```sh
npm install -D clickbox-cli
npx clickbox --version
```

For a one-off check without installing, use `npx --package=clickbox-cli clickbox check --live queries`.

## Commands

| Command | Purpose |
| --- | --- |
| [`clickbox init`](#init) | Configure typed SQL imports in `tsconfig.json` |
| [`clickbox bench`](#bench) | Measure workloads and compare Git revisions |
| [`clickbox check`](#check) | Validate SQL files against a schema |
| [`clickbox ci`](#ci) | Report what a branch changes, for pull requests |
| [`clickbox dev`](#dev) | Run a local ClickHouse with your tables and seed data |
| [`clickbox explain`](#explain) | Show how much of each table a query would read on your server |
| [`clickbox insights`](#insights) | Rank SQL files by what they cost in production |
| [`clickbox migrate`](#migrate) | Create, generate, check, plan and apply migrations |
| [`clickbox schema`](#schema) | Detect drift and manage external definitions |
| [`clickbox backfill`](#backfill) | Plan, run and resume backfills |
| [`clickbox rebuild`](#rebuild) | Change the keys of a table that holds rows |
| [`clickbox lsp`](editor.md#sql-language-server) | Start the SQL language server over stdio |

Commands that connect to a database read its HTTP URL from `CLICKBOX_URL`. See [configuration](configuration.md) for every environment variable. Run only one writing command per target at a time.

## init

```text Usage
clickbox init [--dry-run]
```

Adds the Clickbox content mapper to the nearest `tsconfig.json`, or creates the file. `--dry-run` prints the result without writing. See [typed SQL imports](imports.md#configure-typescript).

## bench

```text Usage
clickbox bench init [--github]
clickbox bench [query.sql] [--compare <revision>] [--head <revision>]
```

| Option | Effect |
| --- | --- |
| `--compare <revision>` | Compare the working tree with a Git revision |
| `--head <revision>` | Compare this revision instead of the working tree. Needs `--compare`. |
| `-p <directory>` | Use the project in this directory |
| `--schema <directory>` | Read table definitions from this directory |
| `--fixture <file>` | Load sample rows for a plain SQL query |
| `--params <json>` | Pass parameters to a plain SQL query |
| `--json` | Print one JSON document to stdout |
| `--html <file>` | Write an offline HTML report |
| `--fail-on-regression` | Exit 1 when a query gets slower or reads more |
| `--fail-on-change` | Exit 1 when query results differ |
| `--no-comment` | Do not comment on the pull request |

See [benchmarks](benchmarks.md) for workloads, comparisons and GitHub Actions.

## check

```text Usage
clickbox check [-p, --project <directory|tsconfig>]
               [--offline | --live | --source desired|history|live]
               [--compare history|live [--fail-on-change]]
               [--performance] [--json] [files or directories...]
```

| Option | Effect |
| --- | --- |
| `-p`, `--project` | Use a specific `tsconfig.json` or the one in a directory |
| `--offline` | Replay local migrations in embedded chDB. The default. |
| `--live` | Check against the database in `CLICKBOX_URL` |
| `--source` | Choose `desired` (saved definitions in `schema/`), `history` (replayed migrations) or `live`. Overrides the mapper's `source` option for this run. |
| `--compare` | Also evaluate a `history` or `live` baseline and report changed contracts. Needs the `desired` source. |
| `--fail-on-change` | Exit 1 when a contract differs from the baseline. Needs `--compare`. |
| `--performance` | Also print [notes about filters](checks.md#find-filters-that-miss-the-sorting-key) that cannot use a sorting key. They never change the exit code. Not available with a live schema. |
| `--json` | Print one JSON report to stdout |

See [query checks](checks.md) for how each mode works and which files are selected.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | All selected SQL passed |
| 1 | Invalid SQL, an incompatible contract, an invalid migration, or a changed contract with `--fail-on-change` |
| 2 | The check could not complete: usage, configuration, filesystem or connection failures, an unavailable baseline or incomplete metadata |

Operational failures take precedence, so a run with both invalid SQL and a connection failure exits 2. Every exit 2 has at least one `CB3001` or `CB3002` diagnostic that says why. Human-readable errors go to stderr.

### JSON report

With `--json`, stdout contains exactly one versioned report, including on failure.

```json
{
  "version": 1,
  "mode": "offline",
  "project": null,
  "checked": 1,
  "errors": 1,
  "diagnostics": [
    {
      "code": "CB1003",
      "message": "UNKNOWN_IDENTIFIER nmae",
      "severity": "error",
      "file": "queries/events.sql"
    }
  ]
}
```

| Field | Description |
| --- | --- |
| `mode` | `offline` or `live`. Null when the run failed before a mode was resolved. |
| `project` | The config path relative to its project root, or null when no `tsconfig.json` is used |
| `checked` | Completed analyses, including rejected statements |
| `diagnostics` | Ordered by file. `file` is project-relative. `range`, when present, has `start` and exclusive `end` positions with a one-based `line` and UTF-16 `column`. A diagnostic without a range applies to the whole file. |
| `notes` | Present with `--performance`. Each note has a `code` (`sorting-key`), `message`, `file`, `table` and `range`. Null when Clickbox could not work out the notes, so an empty list means that it found none. |
| `source`, `impact` | Present for `--source` runs and comparisons. `impact` is itself versioned and holds the baseline, candidate, schema differences, per-file contracts, affected views, limitations and a summary. |

### Diagnostic codes

| Code | Category |
| --- | --- |
| `CB1001` | SQL syntax |
| `CB1002` | Contract, such as a parameter type that does not match its column |
| `CB1003` | Database schema, such as an unknown table or column |
| `CB2001` | Migration |
| `CB3001` | Input, such as a missing path or `CLICKBOX_URL` |
| `CB3002` | Engine, such as a failed connection, an unavailable baseline or a view whose impact could not be assessed |

## ci

```text Usage
clickbox ci [--base <revision>] [-p, --project <directory|tsconfig>]
            [--fail-on <kinds>] [--skip bench] [--html <file>]
            [--no-comment] [--json]
clickbox ci init [-p, --project <directory|tsconfig>]
```

Needs `clickbox-cli` 0.9.0 or later.

| Option | Effect |
| --- | --- |
| `--base <revision>` | The branch this work will merge into, such as `main`. Read from the event in a GitHub `pull_request` workflow. |
| `-p`, `--project` | Use a specific `tsconfig.json` or the one in a directory |
| `--fail-on <kinds>` | Exit 1 for these findings too: `data-loss`, `rewrite`, `backfill`, `contract`, `view`, `deploy`, `regression`, `results`. Separate them with commas. |
| `--skip bench` | Leave out the benchmarks, which need Docker |
| `--html <file>` | Write the benchmark comparison with SQL and query plans |
| `--no-comment` | Do not comment on the pull request |
| `--json` | Print one JSON report to stdout |

| Exit code | Meaning |
| --- | --- |
| 0 | No problems |
| 1 | An invalid, edited or out-of-order migration, an invalid query, a benchmark that your settings do not allow, or a finding named in `--fail-on` |
| 2 | Part of the report could not be produced |

`init` writes a GitHub workflow. Never connects to your database. See the [pull request report](ci.md).

## dev

```text Usage
clickbox dev [--reset] [--reset-on-change] [-- command]
clickbox dev url | list
clickbox dev remove [--yes]
```

Needs `clickbox-cli` 0.9.0 or later, and Docker.

| Command or option | Effect |
| --- | --- |
| `-- command` | Run this with `CLICKBOX_URL` set to the local database. Clickbox exits with its exit code. |
| `--reset` | Delete all local rows, then create the tables and load `seed/` again |
| `--reset-on-change` | Do that for every valid schema change that Clickbox does not [apply in place](dev.md#change-the-schema). That includes a removed view, but not a changed seed file. |
| `dev url` | Print the address of the running database, with its password |
| `dev list` | Show the development databases on this machine |
| `dev remove` | Delete this project's container and data. `--yes` skips the question. |

Uses the definitions in `schema/`, or your migrations if there is no `schema/`, which needs 0.10.0 or later. Never connects to the database in your own `CLICKBOX_URL`. See [local development](dev.md).

## explain

```text Usage
clickbox explain [--params <json>] [--json] <query.sql>
```

Plans one query on the server in `CLICKBOX_URL` and prints how much of each table it would read. ClickHouse stores rows in parts and reads them in granules, blocks of up to 8,192 rows by default.

```sh
npx clickbox explain queries/events.sql --params '{"workspaceId":"42"}'
```

```text
events: 10 of 368 granules, 6 of 6 parts (3,000,000 rows)
  PrimaryKey: 10 of 368 granules, (workspace_id in [42, 42])
On localhost:8123, database app, ClickHouse 26.8.68.13
```

The indented lines are the indexes that apply, in the order that ClickHouse uses them. A table that the query reads twice has two entries.

| Option | Effect |
| --- | --- |
| `--params` | Values for the query's parameters, as a JSON object |
| `--json` | Print one JSON document to stdout |

**Parameters.** The counts depend on the values, so every parameter needs one. Use the values that your application passes. Write large integers as strings, and dates and times as in `"2026-01-01T00:00:00Z"`. Values missing from `--params` come from [`CLICKBOX_SAMPLES`](native-sql.md#parameters-and-settings), except for arrays, tuples and maps.

**What it runs.** The command sends `EXPLAIN` with a five-second limit in read-only mode. It does not run your query. ClickHouse would run some subqueries to plan a query, so the command refuses

- subqueries outside `FROM` and `WITH name AS (…)`, such as `IN (SELECT …)`, `EXISTS` and `(SELECT max(id) FROM events)`
- `IN` followed by a table or another name
- views and tables that read from elsewhere, such as `Distributed`, because they can hide such a subquery. Explain a query on the underlying table instead.
- tables with an `ALIAS` column that contains such an `IN` or a user-defined function
- recursive `WITH` queries, because their plan does not show what they read
- a `WITH` query with the same name as another table. Rename it.

If a row policy on the server contains a subquery, ClickHouse still runs that.

**Reading the result.** The counts come from the data on that server, so use one with realistic data. They are the most that the query can read. A `LIMIT` can stop it earlier. The account needs `SELECT` on the tables. To find filters that cannot use an index without a server, use [`clickbox check --performance`](checks.md#find-filters-that-miss-the-sorting-key). To measure time and memory, use [`clickbox bench`](benchmarks.md).

### Exit codes and JSON

| Code | Meaning |
| --- | --- |
| 0 | The query was planned |
| 1 | Invalid SQL, a refused query, or a missing or invalid parameter value |
| 2 | Usage, file or connection failures |

With `--json`, a failure prints `error` with a [diagnostic code](#diagnostic-codes), a message and, for a syntax error, a `range`. A result has these fields.

| Field | Description |
| --- | --- |
| `server` | `host`, `database` and `version` |
| `tables` | The `name`, `engine` and `rows` of each table in the query. `rows` is null when ClickHouse does not know it. |
| `reads` | One entry for each read of a `MergeTree` table, with `table`, `projection`, `parts`, `granules` and `indexes`. Counts have `selected` and `total`. |
| `reads[].table` | Null for a read from a projection when several tables in the query have a projection of that name |
| `reads[].parts`, `reads[].granules` | Null when ClickHouse gives no index information, for example for a filter that is always false |
| `reads[].indexes` | Every index step in order, with `type`, `name`, `condition`, `parts` and `granules`. The condition `true` means that the index does not apply. |

If `reads` has an entry without a `table`, it can belong to any table in the query with that projection. Otherwise, a table without an entry has no granules to count: it is empty, it is not a `MergeTree` table, or ClickHouse answers from metadata, as for `count()`.

## insights

```text Usage
clickbox insights [query.sql] [--since <period>] [--by time|rows|bytes|memory]
                  [--limit <n>] [--cluster <name>] [--untagged] [--suggest]
                  [-p, --project <directory|tsconfig>] [--json]
```

Needs `clickbox-cli` 0.9.0 or later. Ranks the project's SQL files by their cost in the query log of the server in `CLICKBOX_URL`, or shows each version of one file. See [production query costs](insights.md) for the options, the access it needs and how to read the result.

| Exit code | Meaning |
| --- | --- |
| 0 | The log was read, even if nothing in it matches a file |
| 2 | Usage, file, access or connection failures |

With `--json`, a failure prints `error` with a [diagnostic code](#diagnostic-codes) and a message. A result has these fields.

| Field | Description |
| --- | --- |
| `host`, `database` | From `CLICKBOX_URL` |
| `cluster` | The name given with `--cluster`, or null |
| `servers` | The `name` and `version` of each server whose log was read |
| `complete` | False when servers of the cluster can be missing. If so, `notes` says why. |
| `since`, `by` | The options used |
| `limits` | `time`, `memory` and `threads`. Each is true when at most 20 seconds, 1 GB or two threads were allowed, by the command or by the account's own settings. |
| `compared` | Whether the log could be compared with the period before. If not, `notes` says why. |
| `queries` | One entry for each file, highest cost first. All its versions together: `runs`, `failed`, `refused` (the part of `failed` that never started), `totalMs`, `readRows`, `readBytes` and `peakMemory` (bytes). |
| `queries[].files` | Paths of the files that these versions can belong to. Several when files share or shared a text, and none when the text is unknown. |
| `queries[].deleted` | The part of `files` that is only in the Git history |
| `queries[].p95MsUpperBound` | The highest p95 of the versions, and of the servers they ran on. The p95 of all runs is not higher, apart from ClickHouse's estimate. |
| `queries[].previous` | `runs`, `totalMs`, `readRows`, `readBytes` and `peakMemory` in the period before, or null without a comparison |
| `queries[].change` | Change of the cost of one run, in the unit of `by`. `0.1` is 10% more. Null without a comparison, with fewer than 20 runs in either period, or when the cost went up from 0. |
| `queries[].newVersionSince` | When a new version first ran, or null. See [changes over time](insights.md#changes-over-time). |
| `queries[].versions` | Always present, the latest `firstSeen` first. Each has `hash`, `current` (a file in the working tree has this text, or the file you named does), `firstSeen`, `p95Ms`, `servers` (how many it ran on in the period), `previous` and the same totals. With several servers, `p95Ms` is the highest of them. A version that only ran in the period before has no `runs`. |
| `omitted` | How many entries `--limit` left out |
| `untagged` | The same totals and `p95Ms` for all queries without a tag, or null. With several servers, `p95Ms` is the highest of them. |
| `untagged.queries` | Only with `--untagged`. One entry for each `hash` (ClickHouse's `normalized_query_hash`, as a string), highest cost first, with `kind` (or null), `tables`, `servers`, `previous`, `change`, `p95Ms` and the same totals. `untagged.omitted` is how many `--limit` left out. See [untagged queries](insights.md#see-what-is-behind-the-untagged-queries). |
| `unused` | Files without a run in the period |
| `suggestion` | Only with `--suggest`. `result` is `index`, `none` or `unknown`, and `message` says why. `table` is the table that the query reads, or null if Clickbox could not tell. `index` (for the definition of the table) and `migration` (for a new migration) are null without a suggestion. `trial` has the `benchmarks` with their `params`, `samples`, `inserts`, `storage` and `version`, or null when nothing was tried. See [try an index](insights.md#try-an-index-for-a-query). |
| `notes` | Sentences on why the totals can be too low, what to do when nothing matches, and other remarks. The text output ends with the same ones. |

## migrate

```text Usage
clickbox migrate <command> [directory] [--json]
```

| Command | Purpose | Connects |
| --- | --- | --- |
| `init` | Create a project ID in the migrations directory | No |
| `create <name>` | Scaffold a timestamped `migration.sql` | No |
| `generate <name>` | Compare `schema/` with replayed migrations and write the difference | No |
| `check` | Replay the migrations in disposable chDB | No |
| `status` | List applied and pending statements | Yes |
| `plan` | Preview pending SQL and historical data warnings | Yes |
| `apply` | Apply pending statements in order | Yes |
| `adopt` | Export a baseline from an existing database | Yes |
| `adopt --apply` | Verify and record the baseline without running its DDL | Yes |
| `resolve <attempt-id>` | Verify or clear an uncertain attempt against the live target | Yes |
| `revert <name>` | Generate a forward correction for a migration | No |
| `rebase <name>` | Preview reordering an unpublished migration against a trusted target | Yes |

| Option | Applies to | Effect |
| --- | --- | --- |
| `--preview` | `generate`, `revert` | Print the SQL without writing a migration |
| `--rename table.old=new` | `generate`, `revert` | Treat a dropped and an added column as a rename |
| `--no-rename` | `generate`, `revert` | Treat it as a drop and an add |
| `--rename-table old=new` | `generate`, `revert` | Rename a table |
| `--drop-table name` | `generate`, `revert` | Drop a table. Needs `--allow-destructive`. |
| `--drop-view name` | `generate`, `revert` | Drop a view that is no longer defined. A materialized view also needs `--allow-destructive`. |
| `--drop-dictionary name` | `generate`, `revert` | Drop a dictionary that is no longer defined |
| `--allow-rewrite` | `generate`, `revert` | Permit a change that rewrites stored data, such as widening an integer |
| `--allow-destructive` | `generate`, `revert` | Permit a change that loses stored data |
| `--preserve-history` | `generate`, `revert` | Accept that existing results stay as they are when an incremental view changes |
| `--table name` | `adopt`, `schema pull` | Select an object. Repeat for several. |
| `--repaired` | `resolve` | Record a [stopped change of a replicated table](recovery.md#a-stopped-change-of-a-replicated-table) after you have repaired every replica. Clickbox cannot prove the repair. |
| `--confirm <token>` | `apply`, `rebase` | Approve the plan you reviewed. `apply` refuses if the plan has changed. |

See [migrations](migrations.md) for the workflows.

## schema

```text Usage
clickbox schema diff | accept | restore | push
clickbox schema pull --external --table <name>
```

| Command | Purpose |
| --- | --- |
| `diff` | Compare applied migrations with live metadata. Exits non-zero on drift. |
| `accept` | Capture supported live changes as a forward migration |
| `restore` | Return managed objects to the recorded state |
| `push` | Apply desired SQL directly to a disposable target, bypassing history |
| `pull --external` | Save a read-only definition of a table you do not manage |

`accept`, `restore` and `push` preview first. Repeat with `--confirm <token>`, and with `--allow-destructive` if the command asks for it. When a change is ambiguous, such as a column that may have been renamed, they stop and name the option to add. Some changes need a generated migration instead: `accept` and `restore` cannot handle a renamed table, and `restore` and `push` refuse a type change that rewrites data. See [fix schema drift](drift.md).

`pull` writes a new definition at once. To replace one that has changed, repeat the command with the `--confirm <token>` that it prints.

## backfill

```text Usage
clickbox backfill create <job> --view <name> --from START --to END
                         [--range-column COLUMN]
                         [--strategy range|partition] [--batch-size N]
                         [--unit hour|day|month] [--concurrency N]
clickbox backfill plan | status | pause <job>
clickbox backfill run | resume <job> --ingestion-paused
                      [--batches N] [--concurrency N]
clickbox backfill resolve <job> [--batch INDEX]
clickbox backfill reverify <job> --ingestion-paused
```

| Command | Purpose |
| --- | --- |
| `create` | Write the files for a job that fills a managed materialized view |
| `plan` | Show the batches and the schema the job expects |
| `run` | Run batches |
| `status` | Show saved progress |
| `pause` | Request a stop between batches |
| `resume` | Continue after a pause or failure |
| `resolve` | Check the server's query log for a batch whose response was lost |
| `reverify` | Run only the verification query after a schema change |

| Option | Applies to | Effect |
| --- | --- | --- |
| `--view <name>` | `create` | The materialized view to fill |
| `--from`, `--to` | `create` | The range to fill. Takes integers, dates or timestamps. `--to` is not included. |
| `--strategy` | `create` | `partition` runs one batch per table partition. `range` runs fixed-size batches. |
| `--batch-size N` | `create` | Size of each `range` batch |
| `--unit` | `create` | Unit of `--batch-size` for dates and timestamps: `hour`, `day` or `month`. Defaults to `day`. |
| `--concurrency N` | `create`, `run`, `resume` | Batches to run at once, from 1 to 8 |
| `--batches N` | `run`, `resume` | Stop after N batches |
| `--batch INDEX` | `resolve` | The batch to check. Needed when more than one is uncertain. |
| `--ingestion-paused` | `run`, `resume`, `reverify` | Your confirmation that nothing is writing to the source table. Required. |

See [backfills](backfills.md) for the job files and recovery rules.

## rebuild

```text Usage
clickbox rebuild create <table> [--preview]
clickbox rebuild run | resume <table> --ingestion-paused
                     [--batches N] [--confirm TOKEN]
clickbox rebuild status | pause <table>
clickbox rebuild resolve <table> [--batch INDEX] [--confirm TOKEN]
clickbox rebuild restart <table> [--confirm TOKEN]
```

Needs `clickbox-cli` 0.10.0 or later.

| Command | Purpose | Connects |
| --- | --- | --- |
| `create` | Write the migration that gives a table the keys in `schema/` | Only if `CLICKBOX_URL` is set, to check the target and look for rows that do not fit |
| `run` | Copy and compare the rows in batches | Yes |
| `status` | Show the progress and the next step | Yes |
| `pause` | Request a stop between batches | Yes |
| `resume` | Continue after a pause | Yes |
| `resolve` | Settle an insert or a restart whose outcome is unknown | Yes |
| `restart` | Drop an unfinished copy and start with an empty table | Yes |

| Option | Applies to | Effect |
| --- | --- | --- |
| `--preview` | `create` | Print the SQL without writing a migration |
| `--ingestion-paused` | `run`, `resume` | Your confirmation that nothing is writing to the table. Required. Keep writes paused until `migrate apply` has swapped the tables. |
| `--batches N` | `run`, `resume` | Stop after N batches |
| `--batch INDEX` | `resolve` | The batch to check. Needed when more than one is uncertain. |
| `--confirm <token>` | `run`, `resume`, `resolve`, `restart` | Approve what the command printed before |

See [rebuild a table](rebuilds.md) for the steps in order.
