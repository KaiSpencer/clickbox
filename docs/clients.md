# Promise and Effect clients

A [typed SQL import](imports.md) runs through either API with the same parameters and the same decoded rows. Clickbox borrows the `@clickhouse/client` instance you create. Your application keeps ownership of credentials, connection settings and shutdown, and Clickbox never closes the client.

The examples use the `events` query from the [quickstart](getting-started.md).

## Promise client

```ts
import { createClient } from "@clickhouse/client";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const rows = await events.run(client, { workspaceId: 42n });
  console.log(rows);
} finally {
  await client.close();
}
```

`run()` collects every row into an array. Use `stream()` to process a large result one row at a time.

```ts
for await (const row of events.stream(client, { workspaceId: 42n })) {
  console.log(row.id, row.name);
}
```

Both accept an `AbortSignal` as the last argument. Aborting rejects with the signal's reason, an `AbortError` by default, and cancels the request.

```ts
const rows = await events.run(client, { workspaceId: 42n }, AbortSignal.timeout(5_000));
```

The Promise API has no dependency on Effect.

## Effect client

The adapter ships in the same package. Install Effect with `npm install effect@^4.2.1`, then provide the borrowed client as a layer.

```ts
import { createClient } from "@clickhouse/client";
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(events, { workspaceId: 42n });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

| Method | Returns | Promise equivalent |
| --- | --- | --- |
| `db.query(query, params)` | An Effect of all rows | `query.run()` |
| `db.stream(query, params)` | An Effect `Stream` of rows | `query.stream()` |
| `db.execute(command, params)` | An Effect that runs a [single-row insert](inserts.md#insert-one-row) | `command.execute()` |
| `db.insert(insert, rows)` | An Effect that sends a [bulk insert](inserts.md#bulk-inserts) | `insert.insert()` |
| `db.describe(query)` | An Effect of `{ Row, Params }` Effect Schema structs | `describe(client, query)`, which returns column names and types |

Interrupting a fiber aborts the underlying request. `db.describe` asks the target database for the result columns, so call it once where you need runtime schemas and keep it off the hot path.

## Errors

Both APIs fail with the same tagged errors. With Promises, check `error._tag` or use `instanceof`. With Effect, use `Effect.catchTag`.

| `_tag` | Meaning |
| --- | --- |
| `InvalidParameter` | A value does not fit its declared ClickHouse type, for example `-1n` for a `UInt64`. Raised before any request is sent. |
| `UnsupportedType` | The statement uses a type Clickbox cannot bind or decode. |
| `DatabaseRejected` | ClickHouse returned an error. The server's error is available as `cause`. |
| `TransportError` | The request failed before a complete response arrived. |
| `MalformedResponse` | The response did not match the expected binary format or [result contract](native-sql.md#catch-schema-drift). |

```ts
import { isQueryError } from "clickbox";

try {
  await events.run(client, { workspaceId: -1n });
} catch (error) {
  if (isQueryError(error) && error._tag === "InvalidParameter") {
    // Report the bad input to the caller.
  } else throw error;
}
```

On ClickHouse 25.11 and later, a query that fails part way through a result rejects with `DatabaseRejected` and the server's error. Rows already yielded by `stream()` stay yielded, so treat a failed stream as incomplete.

> [!NOTE]
> Clickbox never retries a write. If the connection drops before a response arrives, an insert may or may not have landed. Check the target before sending it again.

## Without a SQL import

The `query` and `command` factories accept SQL text and a map of parameter types. They skip analysis, so rows are typed as `Record<string, unknown>`.

```ts
import { query } from "clickbox";

const events = query(
  "SELECT id, name FROM events WHERE workspace_id = {workspaceId:UInt64}",
  { workspaceId: "UInt64" },
);
const rows = await events.run(client, { workspaceId: 42n });
```

Prefer a SQL import where you can. It checks the statement against your schema and gives you exact row types.
