# Inserts

Write rows with the same typed imports you use for reads. Clickbox checks the column list against the target table during analysis and validates every value before it is sent.

| Form | Use it for | Call |
| --- | --- | --- |
| [Single-row insert](#insert-one-row) | One row built from typed parameters | `execute()` |
| [Bulk insert](#bulk-inserts) | A batch of rows in one binary request | `insert()` |
| [Async insert](#async-inserts) | A few rows at a time from many processes | `insert()` with `asyncInsert` |

## Insert one row

Save an `INSERT … SELECT` whose select list contains only typed parameters, for example as `commands/insert-event.sql`.

```sql
INSERT INTO events (id, workspace_id, name)
SELECT {id:UInt64}, {workspaceId:UInt64}, {name:String}
```

```ts Promise
import insertEvent from "./commands/insert-event.sql";

await insertEvent.execute(client, { id: 8n, workspaceId: 7n, name: "sent" });
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import insertEvent from "./commands/insert-event.sql";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.execute(insertEvent, { id: 8n, workspaceId: 7n, name: "sent" });
});

await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

With Effect, use `yield* db.execute(insertEvent, event)`. Leave out `name` and TypeScript flags the call. Declare `{id:String}` for a `UInt64` column and the analyzer rejects the file.

- Name one local table and list each column once. Omitted columns take their ClickHouse defaults.
- Each parameter type must match its column exactly, including `Nullable`, `LowCardinality`, tuple names and time zone.
- Listed columns must be ordinary or `DEFAULT` columns. `ALIAS`, `MATERIALIZED` and `EPHEMERAL` columns cannot be written.
- Inline `VALUES`, expressions and a `FROM` clause are outside this form. Use a bulk insert for many rows.

Execution does not look up the schema, so recheck your imports after a schema change.

## Bulk inserts

Put the insert header in its own file, for example `commands/insert-events.sql`. End the file after the format name, with no semicolon and no inline data.

```sql
INSERT INTO events (id, workspace_id, name)
FORMAT RowBinaryWithNamesAndTypes
```

```ts Promise
import insertEvents, { type Row } from "./commands/insert-events.sql";

const rows = [
  { id: 9007199254740993n, workspace_id: 42n, name: "opened" },
  { id: 9007199254740994n, workspace_id: 42n, name: "clicked" },
] satisfies readonly Row[];

await insertEvents.insert(client, rows);
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import insertEvents, { type Row } from "./commands/insert-events.sql";

const rows = [
  { id: 9007199254740993n, workspace_id: 42n, name: "opened" },
  { id: 9007199254740994n, workspace_id: 42n, name: "clicked" },
] satisfies readonly Row[];

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.insert(insertEvents, rows);
});

await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

With Effect, use `yield* db.insert(insertEvents, rows)`. Both APIs take a readonly array. The Promise API accepts an `AbortSignal`, or options such as `{ signal, asyncInsert }`, as an optional third argument. Effect takes the same options without `signal` and forwards interruption to the same implementation.

### Row shape

`Row` is inferred from the column list and your development schema. See [ClickHouse types](types.md) for the value each column type accepts.

- Each row must have exactly the listed properties. Pass an explicit `null` for a nullable value.
- Omit a column from the SQL to use its server default across the whole batch. A listed `DEFAULT` column needs a value in every row.
- Generated columns such as `ALIAS` and `MATERIALIZED` cannot be listed, and Clickbox also excludes `EPHEMERAL` columns.
- Use plain data for nested values. `Float32` inputs round to binary32.

### How a batch is sent

Clickbox validates and buffers the entire batch before sending it, so size batches to fit in memory and leave the input unchanged until the call completes. Invalid input fails with `InvalidParameter`, naming the row index and field path, and nothing is sent. An empty array sends nothing.

The first non-empty batch on each client runs `DESCRIBE` on the target table, so the account needs permission for that. Concurrent calls share the lookup. Later calls reuse the prepared encoder and send a single `INSERT` with a binary body.

Each body carries column names and types, so the server rejects a batch encoded for a schema that has since changed. After a rejection, the next call looks up the table again. It does not resend the failed batch.

After a schema change you can also call `insertEvents.invalidate(client)` to look the table up again on the next batch. It cannot detect every difference from your development schema, such as a changed default expression.

> [!WARNING]
> Clickbox never retries a write. After a batch is dispatched, a cancellation, server error or lost acknowledgement can leave some or all rows written. Check the target before replaying an uncertain batch.

### Equal batches can be dropped

ClickHouse can treat a batch as a repeat of an earlier one and drop it. The insert succeeds and `insert()` reports no error, but no rows are added.

This happens when a batch has the same rows as a recent one and the table remembers recent inserts. Replicated tables do by default. Plain `MergeTree` tables do only when `non_replicated_deduplication_window` is above zero.

It protects you when you send a batch again by hand, but it also drops batches that are meant to be equal, such as two heartbeats with no timestamp. To keep both, include a column that differs, such as an ID or an exact time. [Async inserts](#async-inserts) are not affected.

## Async inserts

Each plain `insert()` usually writes at least one part, and many small parts slow ClickHouse down. When rows arrive a few at a time from many processes or serverless functions, let the server group them.

```ts Promise
import insertEvents from "./commands/insert-events.sql";

const rows = [{ id: 8n, workspace_id: 42n, name: "opened" }];
await insertEvents.insert(client, rows, { asyncInsert: true });
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import insertEvents from "./commands/insert-events.sql";

const rows = [{ id: 8n, workspace_id: 42n, name: "opened" }];

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.insert(insertEvents, rows, { asyncInsert: true });
});

await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

ClickHouse queues the rows and writes them with other queued requests that use the same statement, user and settings. By default it waits up to 200 ms. If you already have a large batch, use a plain `insert()`.

- **Success means the rows were written.** Clickbox always sets `wait_for_async_insert=1`, even if your client or server profile turns it off. Without it, ClickHouse reports success before it has checked or written the rows. Calls therefore take longer, so send them concurrently rather than one after another.
- **One caller can fail another.** Clickbox still checks your values before sending. If ClickHouse then refuses the grouped write, for example because one row breaks a `CHECK` constraint, every call in that group fails with `DatabaseRejected`. The error may describe a row that another caller sent.
- **A failure does not mean nothing was written.** The rows can still arrive after a timeout, a cancellation or a lost connection. ClickHouse reports its own wait timeout as `DatabaseRejected`. Clickbox does not send them again.
- **Equal rows are kept.** Each call carries its own deduplication token, so ClickHouse does not mistake it for a repeat. This also means that sending a call again can store its rows twice.

[Single-row inserts](#insert-one-row) have no such option, because ClickHouse does not queue `INSERT … SELECT`.
