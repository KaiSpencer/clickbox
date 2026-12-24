# Inserts

Write rows with the same typed imports you use for reads. Clickbox checks the column list against the target table during analysis and validates every value before it is sent.

| Form | Use it for | Call |
| --- | --- | --- |
| [Single-row insert](#insert-one-row) | One row built from typed parameters | `execute()` |
| [Bulk insert](#bulk-inserts) | A batch of rows in one binary request | `insert()` |
| [Batching writer](#batch-rows-in-your-process) | Many small events in one long-running process | `writer()` |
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

It protects you when you send a batch again by hand, but it also drops batches that are meant to be equal, such as two heartbeats with no timestamp. To keep both, include a column that differs, such as an ID or an exact time. The [batching writer](#batch-rows-in-your-process) and [async inserts](#async-inserts) are not affected.

## Batch rows in your process

A writer collects rows from many calls and sends them as one insert. Use it in a long-running process, such as an API server, that handles many small events.

```ts Promise
import insertEvents from "./commands/insert-events.sql";

const writer = insertEvents.writer(client, {
  onBatchFailed({ outcome, rows, cause }) {
    console.error(outcome, rows.length, cause);
  },
});

await writer.add({ id: 8n, workspace_id: 42n, name: "opened" });
await writer.write({ id: 9n, workspace_id: 42n, name: "clicked" });
await writer.close();
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import insertEvents from "./commands/insert-events.sql";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  const writer = yield* db.writer(insertEvents, {
    onBatchFailed: ({ outcome, rows, cause }) =>
      Effect.logError(outcome, rows.length, cause),
  });
  yield* writer.add({ id: 8n, workspace_id: 42n, name: "opened" });
  yield* writer.write({ id: 9n, workspace_id: 42n, name: "clicked" });
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(ClickHouse.layer(client))),
);
```

Create one writer per table and share it. Each method of the Promise writer takes an optional `AbortSignal` as its last argument. The Effect writer [differs in a few ways](#the-effect-writer).

| Method | Resolves when |
| --- | --- |
| `add(rows)` | The rows are checked and buffered. **They are not in ClickHouse yet.** |
| `write(rows)` | ClickHouse has confirmed the batch that holds the rows |
| `flush()` | Every batch with rows from earlier calls has been sent and has finished |
| `close()` | The same as `flush()`. The writer refuses new rows from then on |

`add` and `write` take one row or an array. Do not call `write` in a loop that waits for each row, because every call then waits for its own batch. Use `add`, or start the `write` calls together.

Calls made just after `flush` can join a batch it is waiting for, so callers that flush at the same time share a request. An `add` or `write` that fails before its rows join a batch reports that itself. `flush` and `close` do not repeat it.

`await using writer = …` closes the writer at the end of the block.

### When a batch is sent

| Option | Default | Meaning |
| --- | --- | --- |
| `maxRows` | 10,000 | Send once the batch holds this many rows. The most you can set is 1,000,000. |
| `maxBytes` | 8 MiB | Send once the encoded rows reach this size |
| `maxWaitMs` | 1,000 | Send this long after the first row of the batch |
| `maxConcurrentFlushes` | 2 | Batches to send at the same time |
| `maxBufferedBytes` | 64 MiB | Encoded rows to hold in all unfinished batches |

- The rows of one call always stay in one batch, even if that makes it larger than `maxRows` or `maxBytes`.
- With more than one batch in flight, a later batch can be stored first. If order matters, set `maxConcurrentFlushes` to 1 and await each `add`.
- A batch can hold rows from many requests, so it belongs to none of them. It is sent, and `onBatchFailed` is called, in the `AsyncLocalStorage` context where you created the writer. Trace spans and log fields from the request that called `add` or `write` are not visible there. Create the writer at startup, not inside a request.
- When the buffer is full, `add` and `write` wait for space. Await them, or rows pile up in memory while they wait. A single call larger than the whole buffer fails with `InvalidParameter`. The limit covers encoded rows. The rows you pass in, and a temporary copy of the arrays and objects in a nested value while it is encoded, use memory on top.

### When something fails

**A bad value fails only its own call.** Clickbox checks rows before they join a batch. If one is invalid, `add` or `write` fails with `InvalidParameter` and none of that call's rows are sent.

**A failed request fails the whole batch.** If ClickHouse rejects the batch, for example because one row breaks a `CHECK` constraint, every row in it is affected. The writer never sends the batch again, and later rows go into new batches. It reports the failure in three places:

- `onBatchFailed` receives one `BatchFailed` error per batch. It is required because `add` has already returned by then.
- Each `write` call with rows in the batch rejects with the same error.
- `flush` and `close` reject with `FlushFailed` if any batch they wait for fails. That includes a batch that failed earlier if its `onBatchFailed` call is still running, but not batches with only later rows. `failures` lists each `BatchFailed`.

| `BatchFailed` property | Meaning |
| --- | --- |
| `outcome` | `not-sent` if no request was made. `uncertain` if one was: **some or all rows may be stored**, even when ClickHouse returned an error |
| `rows` | The rows in the batch |
| `cause` | The [error](clients.md#errors) from the request, or the reason for the abort |
| `token` | The `insert_deduplication_token` that was sent |

Check the table before you send `uncertain` rows again.

`rows` is read back from the data that was encoded, so changes you make to your objects after `add` resolves do not appear in it. The values are the ones that were sent, so `Float32` numbers are rounded and text can be normalised, such as a `Decimal(9, 2)` value of `1.5` becoming `1.50`.

If `onBatchFailed` throws or rejects, Node prints a warning and the writer keeps working. The `write`, `flush` and `close` calls still get their errors.

`flush` and `close` wait for the callback to finish, and a failed batch counts towards `maxBufferedBytes` until then. A callback that never finishes can therefore block the writer. Do not await the writer's own methods inside it, because they may be waiting for the callback.

### Shutting down

Rows in the buffer are lost if the process stops before they are sent. A script that simply reaches its end waits for them. `process.exit()`, a crash or a signal does not, so close the writer in your own handler.

```ts
import insertEvents from "./commands/insert-events.sql";

const writer = insertEvents.writer(client, { onBatchFailed: console.error });

process.once("SIGTERM", async () => {
  await writer.close(AbortSignal.timeout(10_000)).catch(console.error);
  process.exit();
});
```

If the signal passed to `close` aborts, batches that were never sent fail as `not-sent` and running requests are cancelled as `uncertain`. `close` then stops waiting for `onBatchFailed`, so take the failed rows from its `FlushFailed` error if you want to save them. An `add` or `write` call that is still waiting to join a batch rejects with the reason for the abort instead, and its rows are not in that error.

If you abort `add` or `write` while it waits for space, its rows are dropped. Once `write` has rows in a batch, aborting it only stops the wait, and the batch is still sent. Aborting `flush` also only stops the wait.

### The Effect writer

`db.writer` has the same options and limits. These parts differ:

- **The scope closes it.** When the scope ends, even after a failure or an interruption, the writer sends its remaining rows and waits for `onBatchFailed` to finish. Failures at that point go only to `onBatchFailed`. To share a writer, create it in a layer.
- **`onBatchFailed` returns an Effect.** It can use services, and each call has its own scope for resources such as files. It cannot fail, so handle its errors there. It can still run while the scope closes, so provide its services outside that scope, with `Effect.scoped` before `Effect.provide` as in the example above. If it dies, Node prints a warning and the writer keeps working.
- **`flush` and `close` are Effects, not functions.** Use `yield* writer.flush`.
- **Interruption replaces `AbortSignal`.** Interrupting `add`, `write` or `flush` does what aborting it does. Interrupting `close` gives up on unsent rows.
- **Errors are typed.** Use `Effect.catchTag` with `BatchFailed`, `FlushFailed` or `WriterClosed`. Calls that are still waiting to join a batch when `close` gives up fail with `WriterClosed`.

The scope waits for as long as ClickHouse takes. To limit that, close the writer yourself first. The limit does not cover `onBatchFailed`, which the scope always waits for, so give a slow handler its own `Effect.timeout`.

```ts
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import insertEvents from "./commands/insert-events.sql";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  const writer = yield* db.writer(insertEvents, {
    onBatchFailed: (failure) => Effect.logError(failure),
  });
  yield* Effect.addFinalizer(() =>
    writer.close.pipe(Effect.timeout("10 seconds"), Effect.ignore),
  );
  yield* writer.add({ id: 8n, workspace_id: 42n, name: "opened" });
});
```

### Serverless functions

A platform can freeze your function between requests, and timers stop with it. Use `write`, or call `flush` before you return a response. If each request has only a few rows, an [async insert](#async-inserts) groups them better.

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

[Single-row inserts](#insert-one-row) have no such option.

**A table can queue inserts by itself.** With the table setting `async_insert = 1`, ClickHouse can queue every small insert into it, also a plain `insert()`, a writer's batch and, since ClickHouse 26.10, `INSERT … SELECT`. Clickbox waits for these too, so success still means that the rows were written, and the notes on grouped failures and timeouts above apply to them. The exception is SQL that itself says `SETTINGS wait_for_async_insert = 0`: ClickHouse follows the statement. `command()`, a test seed or a dev fixture can then succeed although the rows never arrive. Migrations do not accept this clause on an `INSERT` of rows.
