<h1 align="center">Clickbox</h1>

<p align="center">The ClickHouse toolbox I always wanted.</p>

<p align="center">
  <a href="https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml"><img src="https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml/badge.svg?event=pull_request" alt="CI" /></a>
</p>

<p align="center">
  <img src="docs/assets/clickbox.gif" width="820" alt="Adding AS label in SQL makes TypeScript flag row.name. Changing it to row.label clears the error." />
</p>

## Features

- [**Typed SQL imports**](docs/editor.md) — Import `.sql` files directly. The TypeScript content mapper infers parameters and result rows in memory, with no code generation or build step.
- [**ClickHouse types**](docs/types.md) — Keep Decimal and DateTime64 precision, infer nested tuples and arrays, and preserve duplicate map keys.
- [**Bulk inserts**](docs/types.md#bulk-inserts) — Infer rows from an INSERT column list and send a validated batch in one request after the first schema lookup.
- [**SQL migrations**](docs/migrations.md#try-the-current-poc) — [Adopt an existing database](docs/migrations.md#adopt-an-existing-database) or [generate migrations](docs/migrations.md#generate-and-review-changes) from SQL definitions. Preview changes with `npx clickbox migrate plan` before applying them.
- [**Materialized view backfills**](docs/backfills.md#run-a-bounded-backfill) — Process historical rows in batches, resume paused jobs and verify results before the next migration.
- [**Query checks**](docs/testing.md#standalone-sql-validation) — Run `npx clickbox check` locally or in CI. It replays migrations in chDB to validate queries without a running ClickHouse server.
- [**Editor support**](docs/editor.md#optional-sql-language-server) — Jump from TypeScript properties to SQL aliases. The VS Code extension adds SQL completions, type hints and links to migrations.
- [**Query execution**](e2e/promise.ts) — Run queries, stream rows and execute writes with `@clickhouse/client`. An [Effect adapter](e2e/consumer.ts) is also available.

## Get started

Check a folder of queries against an existing database with Node 24+ and `CLICKBOX_URL`.

```sh
npm install -D clickbox-cli
npx clickbox check --live queries
```

[Set up typed imports, Effect or offline checks](docs/getting-started.md) · [Test local packages](docs/releasing.md)

## Example

```sql
-- queries/get_events.sql
SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY id
```

```ts
import getEvents from "./queries/get_events.sql";

const rows = await getEvents.run(client, { workspaceId: 42n });
//    ^? { id: bigint; name: string }[]
```

[Run the example](docs/testing.md#running-the-example) · [Set up your editor](docs/editor.md#try-it)

## Real-world examples

Each example seeds a fresh ClickHouse database and checks the results of three typed SQL imports.

| Example and assertions                         | Queries                                                                                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Product analytics](e2e/examples/analytics.ts) | [Conversion funnel](e2e/queries/analytics/funnel.sql) · [Day-seven retention](e2e/queries/analytics/retention.sql) · [Sessions](e2e/queries/analytics/sessions.sql)                          |
| [Usage billing](e2e/examples/billing.ts)       | [Invoice](e2e/queries/billing/invoice.sql) · [Daily usage](e2e/queries/billing/daily-usage.sql) · [Top consumers](e2e/queries/billing/top-consumers.sql)                                     |
| [Observability](e2e/examples/observability.ts) | [Latency percentiles](e2e/queries/observability/latency-percentiles.sql) · [Slow traces](e2e/queries/observability/slow-traces.sql) · [Error rate](e2e/queries/observability/error-rate.sql) |

With [the test prerequisites](docs/testing.md#running-the-suites) installed, run `nub run test:e2e examples` from the repository root.

## Inspiration

[Reylo](https://github.com/reylosql/reylo) inspired Clickbox’s use of TypeScript content mappers for typed SQL imports.
