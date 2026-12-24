# Query checks

`clickbox check` validates every SQL file in a project against a schema and reports broken queries before you deploy. It uses the same analyzer as [typed SQL imports](imports.md), so you can run it in CI with or without TypeScript.

```sh
npm install -D clickbox-cli
npx clickbox check
```

```text
0 errors, 23 files checked (offline)
```

Clickbox asks ClickHouse or embedded chDB to describe each statement, not to run it. One part can still run: ClickHouse can run a scalar subquery, such as `(SELECT max(id) FROM events)`, while it describes the query. In a check against a live database, that [reads your real tables](native-sql.md#what-describing-a-query-reads).

When an `Enum` or `Bool` parameter decides a branch of an `if`, `multiIf` or `CASE WHEN`, Clickbox describes the query with each value, and an error names the values that cause it. See [how each choice is checked](native-sql.md#how-each-choice-is-checked).

## Choose a schema

| Mode | Command | Checks against |
| --- | --- | --- |
| Offline | `npx clickbox check` | Your `migrations/` directory replayed in embedded chDB. This is the default. |
| Schema export | `CLICKBOX_SCHEMA=schema.sql npx clickbox check` | A single SQL file of table definitions |
| Live | `npx clickbox check --live` | The database in `CLICKBOX_URL` |
| Desired | `npx clickbox check --source desired` | Saved definitions in `schema/`, before a migration exists |

The CLI defaults to offline even when `CLICKBOX_URL` is set, so a stray environment variable cannot turn a CI check into a live one. Choose at most one of `--offline`, `--live` and `--source`.

### Check offline

Offline checks need no server and no credentials. Clickbox validates your migrations, replays them and their literal seed rows once in a disposable chDB session, switches the session to read-only and then describes each query.

```sh
npx clickbox check --offline queries
```

The migrations must be replayable. See the [supported SQL](migration-reference.md#supported-sql) for what the replay accepts. For tables another team or tool manages, pull their definitions as read-only contracts with `npx clickbox schema pull --external --table events` and review the exported SQL. Keep secrets out of committed DDL.

Offline analysis uses chDB's native binary, which npm installs as an optional dependency. Keep optional dependencies enabled. Linux and macOS are supported. Windows and musl-based distributions such as Alpine are untested, so use `--live` there.

### Check against a schema export

If you already have your schema as SQL, check against it directly. This needs no migration history, journal or seed data.

```sh
export CLICKBOX_SCHEMA=schema.sql
npx clickbox check --offline queries
```

The path is relative to the project config. Keep the file outside your query directories. To create one, run `SHOW CREATE TABLE events` in your SQL client, remove the database prefix and review the engine and any credentials before saving.

- Use local, unqualified `CREATE TABLE` statements in dependency order, with explicit columns and a Memory or common MergeTree engine. Ordinary `CREATE VIEW` statements are supported.
- Partition keys, codecs, defaults and computed columns can stay. Remove cluster clauses, UUIDs and storage settings other than a numeric `index_granularity`.
- For a distributed deployment, export the underlying local table under the name your application queries. The snapshot models columns only, not replication or routing.

The mapper honours the same variable, watches the file and rebuilds when it changes. A live mapper connection through `CLICKBOX_URL` takes precedence.

### Check against a live database

```sh
export CLICKBOX_URL='http://user:password@localhost:8123/my_database'
npx clickbox check --live queries
```

Live checks read metadata from the current database and skip migration replay. They can also read rows for queries that contain a [scalar subquery](native-sql.md#what-describing-a-query-reads). Use a restricted development account. See the [analysis environment](native-sql.md#analysis-environment) for the access it needs and the limits Clickbox requests.

## Preview a schema change

Edit a table definition under `schema/` and see which queries and inserts change before you write the migration. These commands never apply changes, write a migration or touch the journal.

```sh
npx clickbox check --source desired
npx clickbox check --source desired --compare history
npx clickbox check --source desired --compare live --json
npx clickbox check --source desired --compare history --fail-on-change
```

`--source desired` checks your SQL against the saved definitions. `--compare` evaluates the same files against a baseline as well and reports the difference. `history` replays all local migrations. `live` reads metadata for the objects your project names and needs `CLICKBOX_URL`, with an account that can see every managed object. Objects hidden by database permissions look absent. The check does not know which migrations the database has run, so it also counts names that a migration has dropped or renamed since. If something else uses such a name now, the report lists it as removed.

For example, change `workspace_id` in `schema/events.sql` from `UInt32` to `UInt64`.

```text
history → desired
events changed
  workspace_id UInt32 → UInt64
changed queries/events.sql
  row.workspace_id UInt32 (number) → UInt64 (bigint)
1 changed, 0 broken, 0 fixed, 0 affected views
0 errors, 1 file checked (offline)
```

A direct `SELECT` and a bulk insert that list the column change from `number` to `bigint`. A single-row insert that declares `{workspaceId:UInt32}` fails validation until you change the binding to `UInt64`. Callers then need to pass values such as `42n`.

When the report looks right, [generate the migration](migrations.md#generate-a-migration) and run the comparison again to confirm that history now reproduces the desired schema.

- `--fail-on-change` exits 1 when any successfully inferred contract differs, including changes that come only from edited SQL. Schema-only changes, view review notes and dynamic projections do not trigger it.
- Dependent materialized views are listed for review. The report is conservative and says nothing about whether historical data is safe.
- Aggregate states are compared too, for example `quantileState(0.5)` with a `quantile(0.9)` column. A type does not show every mistake: writing `min(x)` to a `SimpleAggregateFunction(max, …)` column is not reported.
- Some views cannot be assessed, for example one that calls `throwIf` or `hostName`, which Clickbox never runs during analysis. When your change reaches such a view, the comparison reports a `CB3002` error that names it and exits 2. Review that view by hand. Views your change does not reach never fail the comparison.
- For replicated engines adapted during local replay, `columnsOnly` lists tables whose replication settings could not be compared. Against `history`, the rest of the definition, such as the sorting key, is still compared. Against `live`, only their columns are.

To see the same preview in your editor as you type, set the mapper's [`source` option](editor.md#preview-saved-schema-changes).

### Try it in the playground

Edit a table in the [playground](https://clickbox.dev/playground/?demo=impact) and generate its migration. The terminal then runs `clickbox check` to show which saved queries and inserts the change breaks. Everything runs in your browser on sample data.

## Find filters that miss the sorting key

Add `--performance` to list filters that cannot use their table's sorting key, or any other index.

```sh
npx clickbox check --performance
```

```text
queries/signups.sql:1:37 note sorting-key This filter doesn't use the sorting key of events (workspace_id, name).
0 errors, 1 note, 23 files checked (offline)
```

These are the same notes as [in the editor](editor.md#sorting-key-notes), which lists what they cover and how to silence one. They come from your schema alone, so they say nothing about how much data a query reads.

- Notes are not errors and never change the exit code.
- Notes need a schema from local files: your migrations, a schema export or `--source desired`. With `--live`, the command stops with a usage error.
- If Clickbox cannot plan the queries, it prints `Could not work out performance notes` and the rest of the check still counts.
- With `--compare`, notes describe the desired schema and not the baseline.

To see how much of a table a query reads on a real server, use [`clickbox explain`](cli.md#explain).

## Which files are checked

Run the command once per project. Discovery starts at the nearest `tsconfig.json`.

- **With a config**, the project needs a `clickbox-cli` entry in `contentMappers`. Clickbox follows the resolved `files`, `include` and `exclude` patterns, and finds SQL recursively when neither `files` nor `include` is set. The CLI does not follow TypeScript imports, so include every SQL directory explicitly if your patterns are narrow.
- **Without a config**, Clickbox checks `queries/**/*.sql` against `migrations/` under the project root.
- **Explicit paths**, such as `npx clickbox check queries reports/daily.sql`, replace the project selection. They are files or recursive directories relative to the working directory.

Use `-p` or `--project` to select a specific config file or directory. Clickbox skips dependency directories, Git metadata, the migration tree and the directories next to it that hold definitions, backfills and [seed data](dev.md#add-seed-data). Selecting no files, passing an invalid path or targeting a migration directly fails the check.

## Run in CI

For a report on what a branch changes, breaks and needs before it deploys, use [`clickbox ci`](ci.md). To only validate the queries:

```sh
npx clickbox check --offline --json
npx tsrs --noEmit --runExternalCode
```

Keep both. `clickbox check` validates the SQL, and the TypeScript check catches callers that still use an old property name or parameter type. Check against the server version, database and settings you deploy to, because the engine describes each query with sample parameters and cannot guarantee the same answer on a different server.

| Exit code | Meaning |
| --- | --- |
| 0 | All selected SQL passed |
| 1 | Invalid SQL, an incompatible contract, an invalid migration, or a changed contract with `--fail-on-change` |
| 2 | The check could not complete: usage, configuration, filesystem or connection failures, an unavailable baseline or incomplete metadata |

See the [CLI reference](cli.md#json-report) for the JSON report and diagnostic codes.
