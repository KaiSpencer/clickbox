<h1 align="center">Clickbox</h1>

<p align="center">The ClickHouse toolbox I always wanted.</p>

<p align="center">Type-safe SQL, declarative schemas and resumable backfills for ClickHouse.</p>

<p align="center">
  <a href="https://clickbox.dev/">Website</a> ·
  <a href="https://clickbox.dev/docs/">Documentation</a> ·
  <a href="https://clickbox.dev/playground/"><strong>Try the playground ↗</strong></a>
</p>

<p align="center">
  <a href="https://clickbox.dev/playground/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/rename-dark.gif" />
      <img src="docs/assets/rename-light.gif" width="820" alt="Renaming a column in the schema. Clickbox generates the migration and reports the query that still uses the old name. TypeScript then flags row.name in app.ts, and changing it to row.title clears the error." />
    </picture>
  </a>
</p>

## Features

### TypeScript IntelliSense without a build step

Import `.sql` files directly. Clickbox infers parameters and result types without code generation. Rename a column in SQL and TypeScript flags callers that still use the old name.

[Try typed queries ↗](https://clickbox.dev/playground/?demo=queries) · [Set up typed imports](https://clickbox.dev/docs/imports)

### ClickHouse SQL in VS Code

Get completion, column types on hover, diagnostics, quick fixes and formatting in your `.sql` files. The extension uses the Clickbox CLI installed in your project.

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=clickbox.clickbox-sql">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/vscode-dark.gif" />
      <img src="docs/assets/vscode-light.gif" width="820" alt="Editing a query in VS Code. Completion adds the title column, hovering over SELECT shows the TypeScript row, a quick fix corrects a misspelled column, and Go to Definition opens the migration that created the table." />
    </picture>
  </a>
</p>

[Install Clickbox SQL ↗](https://marketplace.visualstudio.com/items?itemName=clickbox.clickbox-sql) · [Editor guide](https://clickbox.dev/docs/editor)

### SQL schemas and migrations

Define your schema in native ClickHouse SQL. Adopt an existing database, generate migrations and preview changes before applying them.

[Try a migration ↗](https://clickbox.dev/playground/?demo=migrations) · [Read the migration guide](https://clickbox.dev/docs/migrations)

### Materialized views and backfills

Backfill historical rows in batches, resume interrupted jobs and verify the results before your next migration.

<p align="center">
  <a href="https://clickbox.dev/playground/?demo=backfills">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/backfill-dark.gif" />
      <img src="docs/assets/backfill-light.gif" width="820" alt="Backfilling 60 million events into a new materialized view, one month at a time. Ctrl+C stops the job after two months. Resuming copies the other four, and every batch is verified." />
    </picture>
  </a>
</p>

[Try a backfill ↗](https://clickbox.dev/playground/?demo=backfills) · [Read the backfill guide](https://clickbox.dev/docs/backfills)

### Local ClickHouse for development

Run `npx clickbox dev -- npm run dev` to start a local ClickHouse in Docker with your tables and seed data. Schema changes that keep all rows are applied when you save them.

[Local development guide](https://clickbox.dev/docs/dev)

### Compare query performance

Run `npx clickbox bench init --github` to scaffold a workload and PR workflow. Edit the generated fixtures, then run `npx clickbox bench --compare main` to compare results, latency, reads and memory in a disposable ClickHouse server.

[Benchmark guide](https://clickbox.dev/docs/benchmarks) · [Nine example benchmarks](e2e/benchmarks/examples.bench.ts)

### Also included

- [ClickHouse type mappings](https://clickbox.dev/docs/types) that preserve Decimal and DateTime64 precision
- [Type-safe bulk inserts](https://clickbox.dev/docs/inserts)
- [Offline query checks with embedded chDB](https://clickbox.dev/docs/checks)
- [SQL language server for other editors](https://clickbox.dev/docs/editor#other-editors)
- [Promise and Effect clients](https://clickbox.dev/docs/clients)
- [A skill for coding agents](https://clickbox.dev/docs/agents), and an account that can plan but not apply

## Getting started

For typed SQL imports in a Node.js 24+ project, install the client and development tools.

```sh
npm install clickbox @clickhouse/client@1.26.0
npm install -D clickbox-cli tsrs@7.1.0 @types/node@24
```

[Configure TypeScript and import your first query](https://clickbox.dev/docs/imports) or [check queries against an existing database](https://clickbox.dev/docs/getting-started).

<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server 26.3 through 26.12. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with `npx clickbox check --live` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->

## Real-world examples

Each example seeds a fresh ClickHouse database and checks the results of three typed SQL imports.

| Example and assertions                         | Queries                                                                                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Product analytics](e2e/examples/analytics.ts) | [Conversion funnel](e2e/queries/analytics/funnel.sql) · [Day-seven retention](e2e/queries/analytics/retention.sql) · [Sessions](e2e/queries/analytics/sessions.sql)                          |
| [Usage billing](e2e/examples/billing.ts)       | [Invoice](e2e/queries/billing/invoice.sql) · [Daily usage](e2e/queries/billing/daily-usage.sql) · [Top consumers](e2e/queries/billing/top-consumers.sql)                                     |
| [Observability](e2e/examples/observability.ts) | [Latency percentiles](e2e/queries/observability/latency-percentiles.sql) · [Slow traces](e2e/queries/observability/slow-traces.sql) · [Error rate](e2e/queries/observability/error-rate.sql) |

With [the test prerequisites](docs/contributing/testing.md#running-the-suites) installed, run `nub run test:e2e examples` from the repository root.

## Contributing

See the [contributor notes](docs/contributing) for the test suites, architecture and release process.

## Inspiration

[Reylo](https://github.com/reylosql/reylo) inspired Clickbox’s use of TypeScript content mappers for typed SQL imports.
