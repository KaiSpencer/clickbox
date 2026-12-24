# Clickbox documentation

Read these guides on the [documentation site](https://clickbox.dev/docs/), which adds search and navigation.

## Using Clickbox

| Guide | Covers |
| --- | --- |
| [Quickstart](getting-started.md) | Check a query, then import it from TypeScript |
| [Typed SQL imports](imports.md) | Compiler setup, the Node loader and bundling |
| [Promise and Effect clients](clients.md) | Running queries, streaming, cancellation and errors |
| [Inserts](inserts.md) | Single-row and bulk inserts |
| [Query checks](checks.md) | Offline, live and desired-schema checks, and CI |
| [Pull request report](ci.md) | What a branch changes, breaks and needs before it deploys |
| [Editor support](editor.md) | TypeScript navigation and the SQL language server |
| [Migrations](migrations.md) | Writing, generating and applying migrations |
| [Local development](dev.md) | A local ClickHouse with your tables, seed data and saved changes |
| [Existing databases](existing-database.md) | Adopting a database, and tables you do not manage |
| [Backfills](backfills.md) | Filling materialized views with historical rows |
| [Table rebuilds](rebuilds.md) | Changing the sorting, primary or partition key of a table with rows |
| [Schema drift](drift.md) | Finding and fixing changes made outside migrations |
| [Recovery](recovery.md) | Failed migrations and long-running statements |
| [Testing](testing.md) | Test materialized views with Promise or Effect |
| [Benchmarks](benchmarks.md) | Compare query performance between revisions |
| [Production query costs](insights.md) | Which SQL files cost the most on a running server |
| [Coding agents](agents.md) | An agent skill, and a database account that can plan but not apply |
| [CLI reference](cli.md) | Every command, option and exit code |
| [Configuration](configuration.md) | Environment variables and config files |
| [ClickHouse types](types.md) | How each SQL type maps to TypeScript |
| [Native SQL analysis](native-sql.md) | What the analyzer supports and how to tune it |
| [Migration reference](migration-reference.md) | Supported SQL, ClickHouse Cloud and the journal |

Every file in this directory is published to the site, so write it for someone installing Clickbox from npm. The site build rejects repository-only commands in these pages.

## Working on Clickbox

Notes for contributors live in [contributing](contributing).

| Document | Covers |
| --- | --- |
| [Testing](contributing/testing.md) | Test suites, fixtures and CI |
| [Profiling](contributing/profiling.md) | Where tests, migrations and the editor spend time and memory |
| [Releasing](contributing/releasing.md) | Versioning, staging and publishing to npm |
| [Architecture](contributing/architecture.md) | Package boundaries and how an import flows through them |
| [Project spec](contributing/project-spec.md) | The original product brief |
| [Migration design](contributing/migration-design.md) | How the migration runner works, and why |
| [Backfill design](contributing/backfill-design.md) | Roadmap and execution boundaries for backfills |
| [Development server](contributing/dev-server.md) | How `clickbox dev` works, and why |
