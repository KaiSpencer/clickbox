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
| [`clickbox check`](#check) | Validate SQL files against a schema |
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

## check

```text Usage
clickbox check [-p, --project <directory|tsconfig>]
               [--offline | --live | --source desired|history|live]
               [--compare history|live [--fail-on-change]]
               [--json] [files or directories...]
```

| Option | Effect |
| --- | --- |
| `-p`, `--project` | Use a specific `tsconfig.json` or the one in a directory |
| `--offline` | Replay local migrations in embedded chDB. The default. |
| `--live` | Check against the database in `CLICKBOX_URL` |
| `--source` | Choose `desired` (saved definitions in `schema/`), `history` (replayed migrations) or `live`. Overrides the mapper's `source` option for this run. |
| `--compare` | Also evaluate a `history` or `live` baseline and report changed contracts. Needs the `desired` source. |
| `--fail-on-change` | Exit 1 when a contract differs from the baseline. Needs `--compare`. |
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
| `resolve <attempt-id>` | Verify an uncertain DDL attempt against live metadata | Yes |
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
| `--preserve-history` | `generate` | Keep prior results when replacing an incremental view |
| `--table name` | `adopt` | Select an object. Repeat for several. |
| `--confirm <token>` | `apply`, `rebase`, `schema` commands | Approve the plan you reviewed |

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

`accept`, `restore` and `push` preview first. Repeat with `--confirm <token>`, and `--allow-destructive` where required. They take the same `--rename`, `--drop-table` and `--drop-view` options as `migrate generate`. See [detect and repair drift](migrations.md#detect-and-repair-drift).

## backfill

```text Usage
clickbox backfill create <job> --view <name> --from N --to N --batch-size N
clickbox backfill plan | status | run | pause | resume | reverify <job>
                       [--ingestion-paused] [--batches N]
```

| Command | Purpose |
| --- | --- |
| `create` | Scaffold a job for a managed materialized view |
| `plan` | Show the batches and the schema the job expects |
| `run` | Run batches. Needs `--ingestion-paused`. `--batches N` stops after N. |
| `status` | Show saved progress |
| `pause` | Request a stop between batches |
| `resume` | Continue after a pause or failure. Needs `--ingestion-paused`. |
| `reverify` | Run only the verification query after a schema change. Needs `--ingestion-paused`. |

See [backfills](backfills.md) for the job files and recovery rules.
