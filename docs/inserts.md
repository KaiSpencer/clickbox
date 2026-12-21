# Inserts

Write rows with the same typed imports you use for reads. Clickbox checks the column list against the target table during analysis and validates every value before it is sent.

| Form | Use it for | Call |
| --- | --- | --- |
| [Single-row insert](#insert-one-row) | One row built from typed parameters | `execute()` |
| [Bulk insert](#bulk-inserts) | A batch of rows in one binary request | `insert()` |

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

With Effect, use `yield* db.insert(insertEvents, rows)`. Both APIs take a readonly array. The Promise API accepts an `AbortSignal` as an optional third argument, and Effect forwards interruption to the same implementation.

### Row shape

`Row` is inferred from the column list and your development schema. See [ClickHouse types](types.md) for the value each column type accepts.

- Each row must have exactly the listed properties. Pass an explicit `null` for a nullable value.
- Omit a column from the SQL to use its server default across the whole batch. A listed `DEFAULT` column needs a value in every row.
- Generated columns such as `ALIAS` and `MATERIALIZED` cannot be listed, and Clickbox also excludes `EPHEMERAL` columns.
- Use plain data for nested values. `Float32` inputs round to binary32.

### How a batch is sent

Clickbox validates and buffers the entire batch before sending it, so size batches to fit in memory and leave the input unchanged until the call completes. Invalid input fails with `InvalidParameter`, naming the row index and field path, and nothing is sent. An empty array sends nothing.

The first non-empty batch on each client runs `DESCRIBE` on the target table, so the account needs permission for that. Concurrent calls share the lookup. Later calls reuse the prepared encoder and send a single `INSERT` with a binary body.

Each body carries column names and types, so the server rejects a batch encoded for a schema that has since changed. A rejection evicts the cached encoder, and the next call describes the table again without replaying the failed batch. After a schema change you can also call `insertEvents.invalidate(client)` to prepare again on the next batch. This compares the live table with the cached encoder. It cannot detect every difference from your development schema, such as a changed default expression.

> [!WARNING]
> Clickbox never retries a write. After a batch is dispatched, a cancellation, server error or lost acknowledgement can leave some or all rows written. Check the target before replaying an uncertain batch.
