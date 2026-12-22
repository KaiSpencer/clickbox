# Promise and Effect clients

A [typed SQL import](imports.md) runs through either API with the same parameters and the same decoded rows. Clickbox borrows the `@clickhouse/client` instance you create. Your application keeps ownership of credentials, connection settings and shutdown, and Clickbox never closes the client.

For the Effect examples, install `effect@^4.2.1`. The examples use the `events` query from the [quickstart](getting-started.md).

## Running a query

```ts Promise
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

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import { createClient } from "@clickhouse/client";
import events from "./queries/events.sql";

const client = createClient({ url: process.env.CLICKBOX_URL! });
try {
  const program = Effect.gen(function* () {
    const db = yield* ClickHouse;
    return yield* db.query(events, { workspaceId: 42n });
  });

  const rows = await Effect.runPromise(
    program.pipe(Effect.provide(ClickHouse.layer(client))),
  );
  console.log(rows);
} finally {
  await client.close();
}
```

## Promise client

`run()` collects every row into an array. With Effect, `db.query()` returns the same array when the program runs. Use `stream()` to process a large result one row at a time.

```ts Promise
for await (const row of events.stream(client, { workspaceId: 42n })) {
  console.log(row.id, row.name);
}
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect, Stream } from "effect";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  yield* Stream.runForEach(
    db.stream(events, { workspaceId: 42n }),
    (row) => Effect.sync(() => console.log(row.id, row.name)),
  );
});

await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

Promise `run()` and `stream()` accept an `AbortSignal` as the last argument. Aborting rejects with the signal's reason, an `AbortError` by default, and cancels the request. With Effect, use `Effect.timeout` to interrupt the query.

```ts Promise
const rows = await events.run(client, { workspaceId: 42n }, AbortSignal.timeout(5_000));
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(events, { workspaceId: 42n });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.timeout("5 seconds"), Effect.provide(ClickHouse.layer(client))),
);
```

The Promise API has no dependency on Effect.

## Effect client

The adapter ships in the same package. Provide the borrowed client as a layer.

| Method | Returns | Promise equivalent |
| --- | --- | --- |
| `db.query(query, params)` | An Effect of all rows | `query.run()` |
| `db.stream(query, params)` | An Effect `Stream` of rows | `query.stream()` |
| `db.execute(command, params)` | An Effect that runs a [single-row insert](inserts.md#insert-one-row) | `command.execute()` |
| `db.insert(insert, rows, options?)` | An Effect that sends a [bulk insert](inserts.md#bulk-inserts) | `insert.insert()` |
| `db.writer(insert, options)` | A scoped Effect of a [batching writer](inserts.md#the-effect-writer) | `insert.writer()` |
| `db.describe(query)` | An Effect of `{ Row, Params }` Effect Schema structs | `describe(client, query)`, which returns column names and types |

Interrupting a fiber aborts the underlying request, except in a [batching writer](inserts.md#the-effect-writer), whose batches are shared. `db.describe` asks the target database for the result columns, so call it once where you need runtime schemas and keep it off the hot path.

## Errors

Both APIs fail with the same tagged errors. With Promises, check `error._tag` or use `instanceof`. With Effect, use `Effect.catchTag`.

| `_tag` | Meaning |
| --- | --- |
| `InvalidParameter` | A value does not fit its declared ClickHouse type, for example `-1n` for a `UInt64`. Raised before any request is sent. |
| `UnsupportedType` | The statement uses a type Clickbox cannot bind or decode. |
| `DatabaseRejected` | ClickHouse returned an error. The server's error is available as `cause`. |
| `TransportError` | The request failed before a complete response arrived. |
| `MalformedResponse` | The response did not match the expected binary format or [result contract](native-sql.md#catch-schema-drift). |

```ts Promise
import { isQueryError } from "clickbox";

try {
  await events.run(client, { workspaceId: -1n });
} catch (error) {
  if (isQueryError(error) && error._tag === "InvalidParameter") {
    // Report the bad input to the caller.
  } else throw error;
}
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(events, { workspaceId: -1n });
}).pipe(
  Effect.catchTag("InvalidParameter", () => {
    // Report the bad input to the caller.
    return Effect.void;
  }),
  Effect.provide(ClickHouse.layer(client)),
);

await Effect.runPromise(program);
```

On ClickHouse 25.11 and later, a query that fails part way through a result rejects with `DatabaseRejected` and the server's error. Rows already yielded by `stream()` stay yielded, so treat a failed stream as incomplete.

> [!NOTE]
> Clickbox never retries a write. If the connection drops before a response arrives, an insert may or may not have landed. Check the target before sending it again.

## Find a file's queries in the query log

[`clickbox insights`](insights.md) ranks your files by what they cost in production. This section is for writing your own queries on the log.

Clickbox gives every request from a SQL import its own query ID, so you can find a file's queries in `system.query_log`. There is nothing to set up in Clickbox. To search the log you need `SELECT` on `system.query_log`, and query logging must be on, which is the ClickHouse default.

```text
clickbox-3f9a1c0b7d2e4a68-7c2ee3ae-8a6e-46d8-9c6d-7919054efd3f
```

After `clickbox-` come 16 characters of a hash of the file's text, then a random UUID. The ID contains no file name, path or parameter values. ClickHouse itself still logs the SQL text, including parameter values, as it does for any client.

To search for a file, work out its hash first.

```sh
shasum -a 256 queries/events.sql | cut -c1-16
```

If your checkout uses Windows line endings, convert them first with `perl -pe 's/\r\n/\n/' queries/events.sql | shasum -a 256 | cut -c1-16`.

```sql
SELECT event_time, query_duration_ms, read_rows, read_bytes, memory_usage
FROM system.query_log
WHERE event_date >= today() - 1
  AND type = 'QueryFinish'
  AND startsWith(query_id, 'clickbox-3f9a1c0b7d2e4a68-')
ORDER BY event_time DESC
LIMIT 20
```

- Any edit to the file changes the hash, even in a comment. Only a switch between Windows and Unix line endings does not. Files with identical text share one.
- Upgrade `clickbox` and `clickbox-cli` together, then rebuild your bundle. If either is older, queries still run but keep the client's random ID.
- The client's random ID also stays on `describe()` calls, on the `DESCRIBE` before a [bulk insert](inserts.md#bulk-inserts) and on queries [without a SQL import](#without-a-sql-import).
- Clickbox does not set `log_comment`, so yours is kept.

## Without a SQL import

The `query` and `command` factories accept SQL text and a map of parameter types. They skip analysis, so rows are typed as `Record<string, unknown>`.

```ts Promise
import { query } from "clickbox";

const events = query(
  "SELECT id, name FROM events WHERE workspace_id = {workspaceId:UInt64}",
  { workspaceId: "UInt64" },
);
const rows = await events.run(client, { workspaceId: 42n });
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import { query } from "clickbox";

const events = query(
  "SELECT id, name FROM events WHERE workspace_id = {workspaceId:UInt64}",
  { workspaceId: "UInt64" },
);
const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(events, { workspaceId: 42n });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

Prefer a SQL import where you can. It checks the statement against your schema and gives you exact row types.
