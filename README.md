<h1 align="center">Clickbox</h1>

<p align="center">The ClickHouse toolbox I always wanted.</p>

<p align="center">
  <a href="https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml"><img src="https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
</p>

<p align="center">
  <a href="e2e/promise.ts">View the example</a> ·
  <a href="docs/testing.md#counting-events">Counting events</a> ·
  <a href="docs/testing.md#adding-an-event">Adding an event</a> ·
  <a href="e2e/queries/event_summary.sql">Joins and aggregates</a> ·
  <a href="docs/editor.md">Editor setup</a>
</p>

I wanted to write a query in a `.sql` file, import it into TypeScript, and get on with building my app. If I changed a column, I wanted my editor to tell me what broke.

<p align="center">
  <img src="docs/assets/clickbox.gif" width="820" alt="Adding AS label in SQL makes TypeScript flag row.name. Changing it to row.label clears the error." />
</p>

Say you want the events for a workspace.

```sql
-- queries/get_events.sql
SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY id
```

Run it with the ClickHouse client you already use.

```ts
import getEvents from "./queries/get_events.sql";

const rows = await getEvents.run(client, { workspaceId: 42n });
//    ^? { id: bigint; name: string }[]

for (const row of rows) {
  console.log(row.name);
}
```

Change `name` to [`name AS label`](e2e/queries/get_events_alias.sql) and TypeScript flags `row.name`. Switch it to `row.label` and you’re done. There’s no interface to update or code to regenerate.

Want to see where `label` came from? Use **Go to Definition** on `row.label` and you’ll land on the alias in your SQL file. With the [VS Code extension](editors/vscode), you can jump from a table in your query to the migration that created it.

Clickbox also uses your [SQL migrations](e2e/migrations) to check queries. If you rename a column in a migration and miss a query that still uses the old name, you’ll find out before you run it.

Try the [migration CLI walkthrough](docs/migrations.md#try-the-current-poc) to create a table, add a column and test a materialized view locally before deploying to a disposable server.

Edit native SQL definitions to [generate and review migrations](docs/migrations.md#generate-and-review-changes), check for drift and [backfill incremental materialized views](docs/backfills.md#run-a-bounded-backfill) independently of deployment.

Already have tables? [Adopt an existing database](docs/migrations.md#adopt-an-existing-database) to capture a SQL baseline, replay it locally and verify it before recording any history.

## Check SQL locally and in CI

Run `clickbox check` to validate SQL against your migrations without starting a server or compiling TypeScript. A standalone project needs a `queries/` directory for SQL and a `migrations/` directory for the schema.

```sh
clickbox check
clickbox check queries/get_events.sql
clickbox check --project ./apps/api --offline --json
clickbox check --live
```

Only `--live` uses `CLICKBOX_URL`. Use a restricted development account. From this checkout, try `nub run clickbox check -p e2e` after installing dependencies. See the [discovery rules, output and exit codes](docs/testing.md#standalone-sql-validation).
