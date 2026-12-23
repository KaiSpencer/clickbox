# Pull request report

`clickbox ci` tells you what a branch does to your ClickHouse schema and queries, in one report. It needs no database and no credentials. Only [benchmarks](#benchmarks) need Docker. The command needs `clickbox-cli` 0.9.0 or later.

```sh
npx clickbox ci --base main
```

```md
## Clickbox: 1 problem, 4 things to review

Adds `daily_mv`. Changes `events`. 3 queries checked, 1 with changed types.

**❌ Must fix**

- `queries/legacy.sql` is not valid.
  - `UNKNOWN_IDENTIFIER`

**⚠️ Review before deploying**

- **Data loss:** `events.legacy`: Stored values will be lost.
- **Rewrite:** `events.workspace_id`: This change may rewrite stored data.
- **Backfill:** `daily_mv` only processes new rows. Rows already in events do not reach daily. No usable backfill job copies them.
- **Changed types:** `queries/read.sql` has different types. Check the code that calls it.
  - `column workspace_id UInt32 (number) → UInt64 (bigint)`

Compared with `f976bece` without connecting to your database.
```

It compares your working tree with the commit where the branch started, so later changes on `main` are not reported as yours. A migration that has reached `main` since then, such as one from an earlier pull request that you built on, counts as deployed. Your migrations are reviewed together with the migrations and backfill jobs that `main` has gained. If they do not fit together, the report lists that and reviews yours alone. When a workflow checks out the merge commit that GitHub makes for a pull request, it compares with the base branch in that commit. Both schemas are replayed in embedded chDB, as for [`clickbox check`](checks.md#check-offline).

[`clickbox check --compare history`](checks.md#preview-a-schema-change) answers a different question. It previews a schema edit before you write its migration, and reports nothing once the migration exists.

## What it reports

| Finding | Meaning | Exit code |
| --- | --- | --- |
| Invalid migrations | [`migrate check`](migrations.md#generate-a-migration) fails, `schema/` and the migrations disagree, or Clickbox cannot deploy a new migration, for example because an `_adopt` baseline defines a table that earlier migrations already manage | 1 |
| Edited or removed migration | The project ID was changed, removed, added to deployed migrations or differs from the one now on the base branch, or the migration is already on the base branch, so a database that ran it refuses to deploy. Moving the whole migrations directory is fine. | 1 |
| Missing backfill job | A new migration [waits for a backfill](backfills.md) that does not exist or cannot run, for example because its SQL uses a missing column or a migration already inserts into its destination | 1 |
| Backfill order | A migration on the base branch waited for a backfill job that your branch removes, or changes so that it cannot run there. A new database could never run that migration. | 1 |
| Migration out of order | A new migration sorts before one that is already on the base branch, or has the same name or timestamp as a different one there | 1 |
| Invalid query | The query does not work with the new schema. Queries that were already broken are listed separately. | 1 |
| Data loss, rewrite | A statement deletes or rewrites stored data | 0 |
| Backfill | A new materialized view reads a table that already has rows, and they do not reach its destination. Commit a [backfill job](backfills.md) that can run for the same source and destination, and it becomes a deployment note to run that job. A job that a migration on the base branch waits for has finished and does not count. Changing or replacing a view that keeps its source and destination is a deployment note. If you [swap](migration-reference.md#swapping-two-tables) one of its tables while the view is dropped, that is only true if a backfill job copied the rows to the new table. | 0 |
| Changed types | A query returns or accepts different types, or starts or stops calculating columns from its parameters. Such columns are not compared. | 0 |
| View | A materialized view writes types that differ from its destination, or could not be checked. Aggregate states [are compared too](checks.md#preview-a-schema-change). | 0 |
| Not UTF-8 | An SQL file of the project has a byte that is [not UTF-8](migrations.md#files-that-are-not-utf-8) | 0 |
| Deployment | A backfill job to run, a parallel one that needs `--concurrency 1` because a view reads its destination, a migration that creates, drops or takes the name of a table that was in `external/`, or anything else that `migrate plan` warns about | 0 |

A statement that does several things is listed once, under the most serious kind. Findings with exit code 0 only inform. Choose the ones that should fail the run:

```sh
npx clickbox ci --fail-on data-loss,rewrite
```

The values are `data-loss`, `rewrite`, `backfill`, `contract` (changed types), `view` and `deploy`, and for [benchmarks](#benchmarks) `regression` and `results`.

If a part cannot finish, the report still shows the others, lists what was not checked and exits 2. When the schema of the base commit is invalid, there is nothing to compare with. The report says so and still checks your branch and its migration history.

## Run on pull requests

```sh
npx clickbox ci init
```

This writes `.github/workflows/clickbox.yml` for an npm project. Change the install step if you use another package manager, then commit the file. An existing file is kept.

On each push to a pull request, the workflow runs `clickbox ci`, writes the report to the job summary and keeps one comment up to date. Clickbox reads the base branch from the pull request, so it needs no `--base`. When a pull request changes nothing that the report covers, it gets no comment, and one from an earlier push is updated.

Do not set `ref` on the checkout step. GitHub then checks out the pull request merged into its base branch, so the report also finds a query that only breaks together with a change on `main`. Keep `fetch-depth: 0`, because Clickbox reads the history of both branches.

Pull requests from forks and Dependabot get the job summary without a comment, because their runs get no token that can write. Leave it that way: a `pull_request_target` workflow would give that token to code from the fork. Pass `--no-comment` to turn comments off. A cancelled run can leave a comment that says benchmarks are running until the next run.

Run your TypeScript check as well. It finds the code that still uses an old column name or type.

> [!WARNING]
> `clickbox ci` runs the `clickbox.config.ts` of the branch. The report contains file, table and column names, and messages about your SQL. Values in your queries are left out. A column that your query and schema do not name is shown by its position. Comments, job summaries and logs of a public repository are public.

### Benchmarks

If the project has [benchmarks](benchmarks.md), `clickbox ci` runs them too and adds the results. They need Docker, and use sample data in a temporary server. The other results are posted first. Benchmarks do not run when the tables and queries that they use are the same on both sides, or while the report has other problems.

Slower queries and different results only inform. To fail the run, use the [benchmark settings](configuration.md#project-configuration), `results: "equal"` on a benchmark, or `--fail-on regression,results`. If benchmarks cannot run, for example without Docker, the exit code is 2. Pass `--skip bench` to leave them out, also on your own machine.

`--html <file>` writes the full comparison with SQL and query plans. The generated workflow uploads it as an artifact. The comment and the job summary contain neither.

### Replace the benchmark workflow

`clickbox ci init` removes the workflow that `clickbox bench init --github` wrote. If you edited that workflow, or already have another `clickbox.yml`, it stays, and the command tells you which step to remove. The report takes over the benchmark comment, and `clickbox bench` stops updating it.

To keep benchmarks in a workflow of their own, pass `--skip bench` to `clickbox ci`. Each command then has its own comment.

## What it cannot see

The report treats every migration on the base branch as deployed. It does not know what a database has actually run, how large its tables are, or whether someone changed it by hand. Review [`clickbox migrate plan`](migrations.md#create-your-first-migration) against the target before you deploy.

It is an early report, not a guarantee. In uncommon setups it can pass a branch that the server refuses, or fail one that would deploy. `migrate plan`, `migrate apply` and `backfill` check again against the database.

Some answers about a [backfill job](backfills.md) are only in the database:

- The report cannot tell whether a job that is already on the base branch has run. If your branch changes its tables or adds rows so that this matters, the job is listed as not checked. Run `npx clickbox backfill status <job>` against the target.
- A job needs an empty destination. The report finds rows that a migration inserts there first, also through a materialized view. It does not know about rows that a database already has, or that another job or a scheduled view writes.
- The SQL of a job is checked without running it, so the report cannot tell whether `verify.sql` will return one row with a true `ok`. If the SQL uses a function or source that Clickbox refuses in queries, such as `url()` or `dictGet()`, that file is listed as not checked.

Keep `.clickbox.json` when you move a migrations directory. Without that ID, Clickbox recognizes a moved directory only by a migration with the same name or content.

Data loss, rewrites and backfills come from migrations. In a project with only `schema/`, the report lists them as not checked. It does the same for deployment when the base branch already has SQL that Clickbox can only analyse, such as replicated engines. New SQL of that kind then does not fail the run either.

It needs a migrations directory or saved definitions in `schema/`. Projects that only have a [schema export](checks.md#check-against-a-schema-export) can use `clickbox check`.

## JSON output

`--json` prints one document instead of the report. The job summary is still written.

| Field | Contents |
| --- | --- |
| `version` | Always 1 |
| `base` | The commit the branch was compared with |
| `problems` | Findings that must be fixed, with `kind`, `subject`, `message` and optional `details`. `existing` is true when the base commit has the same broken query. |
| `reviews` | Findings that only inform, in the same form |
| `warnings` | Files that are not UTF-8, with `file`, `line`, `column` and `message`. Left out when there are none. |
| `schema` | Objects whose definition changed, with `status` `added`, `changed` or `removed`. Null when there was nothing to compare with. |
| `queries` | How many queries were checked, added and removed, and how many changed types |
| `benchmarks` | The ClickHouse `version`, whether results were `compared` with the base commit, and `cases` with the `status` of each benchmark. `fails` is true when your settings do not allow it. Null when no benchmarks ran. |
| `unchecked` | Parts without a result, with a `reason`. `failed` is true for the ones that cause exit code 2. |
