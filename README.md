<h1 align="center">Clickbox</h1>

<p align="center">The ClickHouse toolbox I always wanted.</p>

<p align="center">
  <a href="https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml"><img src="https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
</p>

<p align="center">
  <a href="e2e/promise.ts">View the example</a> ·
  <a href="docs/testing.md#counting-events">Counting events</a> ·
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

## Insert an event

Save this statement as [commands/insert-event.sql](e2e/commands/insert-event.sql).

```sql
INSERT INTO events (id, workspace_id, name)
SELECT {id:UInt64}, {workspaceId:UInt64}, {name:String}
```

Use `SELECT` without a `FROM` clause to supply one row. This lets ClickHouse’s SQL parser expose every parameter to the type checker. The import exposes a typed command. Choose either API to insert one row.

```ts
import insertEvent from "./commands/insert-event.sql";

const event = { id: 9007199254740993n, workspaceId: 42n, name: "sent" };
await insertEvent.execute(client, event);
```

Inside an Effect generator with the ClickHouse service, use `yield* db.execute(insertEvent, event)`. Both calls return void on success. See the [Promise](e2e/promise.ts) and [Effect](e2e/consumer.ts) examples for a count before and after the write.

The editor and compiler check each named column and its exact type using table metadata. They never execute the imported INSERT. At runtime the driver binds values separately and Clickbox checks their ranges. A lost response can leave the write outcome unknown. Clickbox does not retry it.
