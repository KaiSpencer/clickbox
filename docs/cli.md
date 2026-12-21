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

Use Node 24+, Git and a running Docker daemon. Start in a trusted project with Clickbox SQL imports and local migrations or saved table definitions.

```sh
npx clickbox bench init --github
npx clickbox bench
npx clickbox bench --compare main --html bench.html
```

`init` finds a supported SELECT, replays local schema SQL in a disposable ClickHouse server and writes an editable first workload and sample data generators. Existing files are kept. Review the values, data distributions and table selection before drawing conclusions. Complex views, unsupported parameters and unusual schemas may need hand-written fixtures.

### Define a workload

Export an array from `benchmarks/**/*.bench.ts`. Each SQL import identifies an application query and provides parameter types through the existing content mapper. Include the benchmark TypeScript files in your tsconfig to type-check them.

```ts
import { bench, fixture } from "clickbox/bench";
import retention from "../queries/retention.sql";

export default [
  fixture("activity", "./activity.sql", { rows: 100_000 }),
  bench("Retention", retention, { workspaceId: 1n }),
];
```

An optional fourth argument controls result checks. For example, `bench("Retention", retention, { workspaceId: 1n }, { ordered: true, results: "equal" })` checks row order and fails on differences. The default `"report"` surfaces changes. Use `"ignore"` for performance-only queries with volatile outputs.

Declare each fixture table once across the workload. Fixture paths resolve relative to the benchmark module. Supply a deterministic SELECT with the table's column order. Clickbox splits the requested rows across five inserts using `offset` and `size`.

```sql
SELECT 1, number % 1000,
       toDateTime('2026-01-01', 'UTC') + number * 10, 'view'
FROM numbers({offset:UInt64}, {size:UInt64})
```

A single INSERT or a SELECT without the size placeholder runs once. A local .parquet, .csv (no header), .jsonl or .ndjson file loads once through the driver. Avoid current timestamps and random IDs if results depend on them.

### Run comparisons

```sh
npx clickbox bench --compare HEAD
npx clickbox bench --compare main --head feature --json
npx clickbox bench queries/retention.sql --compare main --json
npx clickbox bench -p ./app --compare main --fail-on-regression --fail-on-change
```

For plain SQL without a benchmark module, pass a query and `--params` or `--fixture`. The fixture SQL filename supplies the destination table.

```sh
npx clickbox bench queries/retention.sql --schema schema \
  --fixture benchmarks/activity.sql --params '{"workspaceId":1}'
```

The working tree supplies the workload and fixtures for both sides. By default the candidate uses working-tree SQL. Pass `--compare <base> --head <candidate>` to read both sets of schema and query SQL from Git at the same paths. Neither revision is checked out. Explicit `--head` comparisons skip PR comments. The current workload must reference files present at the candidate revision. New queries are measured on the current side only. Removed benchmarks are outside the current workload. The CLI replays SQL files in lexical path order from the schema directory next to migrations when present, otherwise migrations. Use `--schema DIR` to choose a directory explicitly. Use local, unqualified table names and order dependent objects before their consumers. This replay does not run a deployment or backfill journal.

The runner ignores `CLICKBOX_URL`. It creates fresh databases on one disposable server, loads identical fixture definitions, then alternates executions. The driver sends parameters to ClickHouse. Use stable, bounded results (100,000 rows and 16 MiB per execution). Comparison uses column names, types and unordered serialized rows including duplicates. Unstable outputs stop the run. Floating-point differences count as changes. Plans and SQL appear in JSON and the offline HTML report. Treat these files as sensitive.

Duration, read rows, read bytes and memory are compared pairwise. A signal requires at least 90% of measured pairs to move in the same direction by at least 25% and the metric floor (5 ms, 8,192 rows, 64 KiB or 1 MiB). Opposing signals produce a trade-off. Ingestion includes input generation and storage is sampled after loading. These observations can vary with scheduling and background merges.

The default is informational. Exit 1 signals a regression (including a trade-off with a regression) under `--fail-on-regression` or different outputs under `--fail-on-change`. Exit 2 means the run could not complete. `--json` emits one document on stdout, including on exit 1. `schemaVersion` is 1, `version` identifies ClickHouse, and `revisions.base` and `revisions.head` are full Git SHAs (null for an absent baseline or a working-tree candidate). Each entry in `cases` has a name, result-change flag, plans and raw baseline and candidate samples with numeric ms, rows, bytes, marks and memory. Match `summary` entries by title for the verdict and regression flag. Each query summary includes a `directions` object keyed by metric (for example, `{"rows":"Regression","ms":"Improvement"}`). Metrics without a sustained signal are omitted. Both query result and query condition caches are disabled so warmups cannot hide scan costs.

### GitHub Actions

`bench init --github` adds an npm workflow for a repository-root project. Adapt the installation step for other package managers. Use a full checkout of the PR head with the base commit available. On a pull_request event, `clickbox bench` automatically compares the event's base SHA, writes a job summary and updates one GitHub Actions comment from pending to completed or failed. A live head check skips superseded runs. Pending starts when the CLI starts. Cancellation can leave a pending comment until the next run.

Only pass `GITHUB_TOKEN` with `pull-requests: write` to trusted same-repository runs. Config, benchmark modules and SQL are executable inputs. Keep untrusted contributions on read-only pull_request jobs without secrets. Forks and Dependabot get the summary without comment writes. `--no-comment` suppresses PR writes. An explicit comparison against another revision also suppresses them.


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
