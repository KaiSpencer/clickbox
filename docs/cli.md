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
| [`clickbox migrate`](#migrate) | Create, generate, check, plan and apply migrations |
| [`clickbox schema`](#schema) | Detect drift and manage external definitions |
| [`clickbox backfill`](#backfill) | Plan, run and resume backfills |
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
      "message": "UNKNOWN_IDENTIFIER",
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
            [--fail-on <kinds>] [--json]
```

| Option | Effect |
| --- | --- |
| `--base <revision>` | The branch this work will merge into, such as `main`. Read from the event in a GitHub `pull_request` workflow. |
| `-p`, `--project` | Use a specific `tsconfig.json` or the one in a directory |
| `--fail-on <kinds>` | Exit 1 for these findings too: `data-loss`, `rewrite`, `backfill`, `contract`, `view`, `deploy`. Separate them with commas. |
| `--json` | Print one JSON report to stdout |

| Exit code | Meaning |
| --- | --- |
| 0 | No problems |
| 1 | An invalid, edited or out-of-order migration, an invalid query, or a finding named in `--fail-on` |
| 2 | Part of the report could not be produced |

Never connects to a database. See the [pull request report](ci.md).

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
| `--rename table.old=new` | `generate` | Treat a dropped and an added column as a rename |
| `--no-rename` | `generate` | Treat it as a drop and an add |
| `--rename-table old=new` | `generate` | Rename a table |
| `--drop-table name` | `generate` | Drop a table. Needs `--allow-destructive`. |
| `--drop-view name` | `generate` | Drop a materialized view that is no longer defined. Needs `--allow-destructive`. |
| `--allow-rewrite` | `generate` | Permit a change that rewrites stored data, such as widening an integer |
| `--allow-destructive` | `generate`, `revert`, schema writes | Permit a change that loses stored data |
| `--preserve-history` | `generate` | Accept that existing results stay as they are when an incremental view changes |
| `--table name` | `adopt` | Select an object. Repeat for several. |
| `--confirm <token>` | `apply`, `rebase`, `schema` commands | Approve the plan you reviewed. `apply` refuses if the plan has changed. |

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

`accept`, `restore` and `push` preview first. Repeat with `--confirm <token>`, and `--allow-destructive` where required. They take the same `--rename`, `--drop-table` and `--drop-view` options as `migrate generate`. See [fix schema drift](drift.md).

## backfill

```text Usage
clickbox backfill create <job> --view <name> --from START --to END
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
