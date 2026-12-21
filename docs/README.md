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
| [Migrations](migrations.md) | Writing, generating, adopting and applying migrations |
| [Backfills](backfills.md) | Resumable, verified backfills for materialized views |
| [Testing](testing.md) | Test materialized views with Promise or Effect |
| [Editor support](editor.md) | TypeScript navigation and the SQL language server |
| [ClickHouse types](types.md) | How each SQL type maps to TypeScript |
| [Native SQL analysis](native-sql.md) | What the analyzer supports and how to tune it |
| [CLI reference](cli.md) | Every command, option and exit code |
| [Configuration](configuration.md) | Environment variables and config files |

Every file in this directory is published to the site, so write it for someone installing Clickbox from npm. The site build rejects repository-only commands in these pages.

## Working on Clickbox

Notes for contributors live in [contributing](contributing).

| Document | Covers |
| --- | --- |
| [Testing](contributing/testing.md) | Test suites, fixtures, CI and profiling |
| [Releasing](contributing/releasing.md) | Versioning, staging and publishing to npm |
| [Architecture](contributing/architecture.md) | Package boundaries and how an import flows through them |
| [Project spec](contributing/project-spec.md) | The original product brief |
| [Migration design](contributing/migration-design.md) | Target design for the migration runner |
| [Backfill design](contributing/backfill-design.md) | Roadmap and execution boundaries for backfills |
| [POC 1](contributing/poc-1.md) | The first milestone plan |
