# Benchmarks

Find out whether a change makes your queries slower before you merge it. `clickbox bench` runs your queries on sample data in a temporary ClickHouse server, and can compare two Git revisions.

You need Node.js 24 or later, Git and Docker running. Your project needs [typed SQL imports](imports.md) and either local migrations or saved table definitions.

## Run your first benchmark

```sh
npx clickbox bench init
npx clickbox bench
npx clickbox bench --compare main --html bench.html
```

`init` picks a `SELECT` from your project, then writes a benchmark and sample data for it. Existing files are kept.

Review the generated values and data before you trust the numbers. Complex views, unsupported parameters and unusual schemas may need sample data written by hand.

> [!WARNING]
> Benchmark files and SQL run as code, so only use this in projects you trust. Reports contain your SQL and query plans, so treat them as sensitive.

Benchmarks never touch your database. The command ignores `CLICKBOX_URL`.

## Write a benchmark

Export an array from a file that matches `benchmarks/**/*.bench.ts`. Add these files to your `tsconfig.json` to type-check them.

```ts
import { bench, fixture } from "clickbox/bench";
import retention from "../queries/retention.sql";

export default [
  fixture("activity", "./activity.sql", { rows: 100_000 }),
  bench("Retention", retention, { workspaceId: 1n }),
];
```

- `fixture` fills a table with sample rows. Declare each table once. The path is relative to the benchmark file.
- `bench` names a query and gives it parameters.

### Create sample data

Write a `SELECT` that returns the table's columns in order. Clickbox splits the rows across five inserts using `offset` and `size`. Use both: with `size` alone, every insert repeats the same rows.

```sql
SELECT 1, number % 1000,
       toDateTime('2026-01-01', 'UTC') + number * 10, 'view'
FROM numbers({offset:UInt64}, {size:UInt64})
```

A single `INSERT`, or a `SELECT` without `size`, runs once. You can also load a local `.parquet`, `.csv` (no header), `.jsonl` or `.ndjson` file. Avoid current timestamps and random IDs if results depend on them.

The number of fixture rows in the report is what the tables hold after loading. It can be lower than what you loaded, for example for a `Null` table, or when a `ReplacingMergeTree` table has merged rows. ClickHouse cannot count the rows of some tables, such as a `Set` table. For those, the number can be too high if the query filters rows.

If a materialized view reads from the table, the insert rate for a data file, a single `INSERT` or a query that filters rows can be too high, because ClickHouse also counts the rows that the view writes.

### Check the results too

By default the report tells you when a query returns different rows. Pass a fourth argument to change that.

```ts
import { bench } from "clickbox/bench";
import retention from "../queries/retention.sql";

export default [
  bench("Retention", retention, { workspaceId: 1n }, { ordered: true, results: "equal" }),
];
```

| Option | Effect |
| --- | --- |
| `results: "report"` | Show differences. The default. |
| `results: "equal"` | Fail when results differ |
| `results: "ignore"` | Measure speed only, for queries whose output always changes |
| `ordered: true` | Also check row order |

Results are compared by column name, type and row, including duplicates. Small floating-point differences count as changes. Keep each result under 100,000 rows and 16 MiB. A query that returns different rows on each run stops the benchmark.

### Benchmark a single query

You can skip the benchmark file for a plain SQL query. The sample data file's name is the table to fill.

```sh
npx clickbox bench queries/retention.sql --schema schema \
  --fixture benchmarks/activity.sql --params '{"workspaceId":1}'
```

## Compare two versions

| Command | Compares |
| --- | --- |
| `npx clickbox bench --compare HEAD` | Your uncommitted changes with the last commit |
| `npx clickbox bench --compare main` | Your working tree with `main` |
| `npx clickbox bench --compare main --head feature` | Two revisions, without checking either out |

Benchmarks and sample data always come from your working tree, so both sides run the same work. Queries that exist only on the new side are measured without a comparison.

Tables are created from `schema/` when it exists, otherwise from your migrations. Pass `--schema <directory>` to choose. Files run in path order, so put tables before the views that use them, and leave database names out.

### Read the report

Clickbox runs both versions in turn and compares time, rows read, bytes read and memory. It reports a change only when at least 90% of runs move the same way by at least 25%, and by more than a minimum amount.

| Metric | Minimum change |
| --- | --- |
| Time | 5 ms |
| Rows read | 8,192 |
| Bytes read | 64 KiB |
| Memory | 1 MiB |

If one metric improves and another gets worse, the report calls it a trade-off. Insert time includes generating the data, and storage is measured after loading. Timings vary with machine load, so treat small differences with care.

Change the thresholds and number of runs in [configuration](configuration.md#project-configuration).

### Fail on a regression

Comparisons are informational by default. Add flags to make them fail.

```sh
npx clickbox bench --compare main --fail-on-regression --fail-on-change
```

| Exit code | Meaning |
| --- | --- |
| 0 | The run finished |
| 1 | A query regressed with `--fail-on-regression`, or results differ with `--fail-on-change` or `results: "equal"` |
| 2 | The run could not finish |

## Run on pull requests

The [pull request report](ci.md) runs your benchmarks together with checks of the schema and queries. Run `npx clickbox ci init` to set it up.

For a workflow with only benchmarks, `npx clickbox bench init --github` adds one for an npm project at the top level of your repository. Change the install step if you use another package manager.

On a pull request, `clickbox bench` compares against the commit the branch started from, writes a job summary and keeps one comment up to date. Later changes on the base branch don't affect the result. If you merge the base branch into the pull request, it compares against the merged commit instead.

The workflow needs the full Git history, so keep `fetch-depth: 0` on the checkout step. Without it the run stops with exit code 2. If you check out GitHub's merge commit rather than the pull request branch, the comparison uses the base commit it contains, and `fetch-depth: 2` is enough. The report then also names the merge commit it measured.

> [!WARNING]
> Pass `GITHUB_TOKEN` with `pull-requests: write` only to trusted runs from the same repository. Run contributions from forks as read-only `pull_request` jobs without secrets.

Forks and Dependabot get the summary without a comment. Pass `--no-comment` to turn comments off. Comparing against a different revision also turns them off, and so does a [pull request report](ci.md#replace-the-benchmark-workflow) that includes the benchmarks. A cancelled run can leave a pending comment until the next run.

## Read the JSON output

`--json` prints one document to stdout, including when the exit code is 1.

| Field | Contents |
| --- | --- |
| `schemaVersion` | Always 1 |
| `version` | The ClickHouse version used |
| `revisions` | Full Git SHAs for `base` and `head`. Null when there is no base, or when the head is your working tree. |
| `cases` | Each benchmark with its plans, whether results changed and every measurement |
| `summary` | The verdict for each benchmark, matched to `cases` by title. `directions` lists the metrics that changed, such as `{"rows":"Regression","ms":"Improvement"}`. |

Query caches are turned off, so warm-up runs can't hide the cost of a scan.
