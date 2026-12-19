# ClickHouse types

[SQL imports](editor.md) infer the same application values for Promise and Effect. The SQL type controls validation, native parameter binding and binary result decoding. The supported parameter types also work in [single-row INSERTs](testing.md#adding-an-event) with matching column types.

```sql
SELECT id, balance, tags, received_at
FROM accounts
WHERE id = {id:UUID}
```

For a table with a UUID, a Decimal(18, 2), a Map(String, Nullable(UInt64)) and a DateTime64(9, 'UTC'), a decoded row can look like this.

```ts
const row = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  balance: "123.40",
  tags: [["views", 20n], ["views", null]],
  received_at: "2026-12-19T14:30:00.123456789Z",
};
```

## Application values

| ClickHouse | TypeScript | Rules |
| --- | --- | --- |
| String | `string` | Well-formed Unicode and strict UTF-8, including inside containers |
| Bool | `boolean` | Use true or false |
| UUID | `string` | Hyphenated hexadecimal, lowercase on output |
| Int8/16/32, UInt8/16/32 | `number` | Integers within the declared range |
| Int64, UInt64 | `bigint` | Exact signed or unsigned 64-bit range |
| Float32, Float64 | `number` | Finite inputs. Float32 rounds to binary32 and rejects overflow and nonzero values that round to zero. Native numeric binding normalizes negative zero to zero. |
| Date, Date32 | `string` | Calendar dates such as `2024-02-29` |
| DateTime, DateTime64(p) | `string` | UTC ISO timestamps ending in Z with exactly p fractional digits, none for DateTime |
| Decimal(P, S), Decimal32/64/128/256(S) | `string` | Plain decimal text with at most S fractional digits. Results always have S digits after the point when S is positive. |
| Nullable(T) | `T \| null` | Required property. Missing and undefined values fail validation. |
| LowCardinality(T) | `T` | String or Nullable(String) |
| Array(T) | `ReadonlyArray<T>` | Dense arrays, including empty and nested arrays |
| Tuple(A, B) | `readonly [A, B]` | Exact positional arity |
| Tuple(x A, y B) | `{ readonly x: A; readonly y: B }` | All fields named, unique simple identifiers, exact keys |
| Map(K, V) | `ReadonlyArray<readonly [K, V]>` | Ordered entries with duplicates. Keys can be String, UUID or a supported integer. |

The [compatibility query](../e2e/queries/types.sql) and [examples](../e2e/compatibility/types.ts) show the native parameter syntax and expected values. Use `as const` for tuple literals stored in variables. A JavaScript Map would discard repeated keys.

## Precision and time zones

SQL imports bind timestamps in UTC even when the session uses another zone. ClickHouse may report an unqualified timestamp projected from a parameter with an explicit UTC zone. Clickbox binds the input in UTC and casts to the declared zone, preserving both occurrences of a repeated local time during daylight saving changes. DateTime64 supports scales 0–9 and defaults to 3. Clickbox uses whole seconds and an independent fractional part so pre-epoch instants retain their precision.

Date spans 1970-01-01 through 2149-06-06. Date32 spans 1900-01-01 through 2299-12-31. DateTime spans the unsigned 32-bit Unix seconds range. DateTime64 starts in 1900 and runs through 2299, with scale 9 ending at 2262-04-11T23:47:16.854775807Z.

Decimal precision ranges from 1 to 76, with scale from zero through precision. Width aliases use precisions 9, 18, 38 and 76 respectively. Bind `"1.2"` for Decimal(9, 2) and read `"1.20"`. Numbers, exponents, overflow and extra fractional digits fail validation.

## Limits

- For Decimal inside Array, Tuple or Map, SQL imports bind the decimal leaves as strings and use a native CAST to the declared type. For example, `{prices:Array(Decimal(18, 2))}` becomes `CAST({prices:Array(String)} AS Array(Decimal(18, 2)))`. The imported query’s `.sql` shows the executable SQL. Its `.params` retains the declared types. The low-level query and command factories reject raw statements whose declared parameters need these conversions. Use a SQL import for those statements.
- Use Array(Nullable(T)) for optional elements. Nullable cannot surround a container, another Nullable or LowCardinality. Types can be nested up to 32 levels.
- The analyzer rejects unsupported bindings before execution. INSERT columns must match the complete declared type, including wrappers, tuple names and time zone. Whitespace and equivalent Decimal aliases are normalized.
- Runtime reads use RowBinaryWithNamesAndTypes. JSON objects cannot preserve duplicate map keys. Embedded tests project ordered key-value pairs and exact decimal text before parsing JSON. Live tests verify the original binary rows.
- Bindings remain limited to the input table and simple column Identifier parameters. Result decoding additionally supports 128/256-bit integers as bigint, IPv4 and IPv6 as text, Enum labels as strings, FixedString as Uint8Array (including NUL padding), Point as a readonly number pair, and LowCardinality(String) map keys.
- Other results with an available RowBinary reader, including Dynamic, plain JSON and Variant, use `unknown` for that field. Narrow the decoded value before use. Plain JSON uses a Map of flattened paths. These opaque values use the upstream reader directly. Inside Dynamic, JSON and Variant a timestamp can be a Date, a decimal a bigint and scale pair, and a string can use replacement characters for invalid UTF-8. Project a value to a concrete supported type when those distinctions matter. Typed JSON paths, unsupported map layouts and results without a safe binary reader require an explicit projection to a supported type. [Native analysis](native-sql.md) explains dynamic rows and optional schema checks.

## Bulk inserts

Put the header in [insert-events.sql](../e2e/commands/insert-events.sql). End the file after the format name, without a semicolon or inline data.

```sql
INSERT INTO events (id, workspace_id, name)
FORMAT RowBinaryWithNamesAndTypes
```

```ts
import insertEvents, { type Row } from "./commands/insert-events.sql";

const rows = [
  { id: 9007199254740993n, workspace_id: 42n, name: "opened" },
  { id: 9007199254740994n, workspace_id: 42n, name: "clicked" },
] satisfies readonly Row[];

await insertEvents.insert(client, rows);
```

With Effect, use `yield* db.insert(insertEvents, rows)`. Both APIs take a readonly array. The Promise API accepts an optional third argument for an AbortSignal. Effect forwards interruption to the same implementation.

Use a local table and list each writable column once. Each row must have exactly those properties. Include an explicit `null` for a nullable value. Omit a column from the SQL to use its server default across the batch. A listed DEFAULT column requires a value in every row. Generated columns such as ALIAS and MATERIALIZED cannot be listed. Clickbox also excludes EPHEMERAL columns. Float32 inputs round to binary32 as in single-row inserts.

The mapper infers `Row` from the development schema. Loading or bundling the SQL needs no credentials. The first nonempty batch on each borrowed client needs permission to DESCRIBE the target. Concurrent calls share that lookup. Later calls reuse the encoder and send a single INSERT with a separate binary body. Empty arrays send nothing.

A server rejection evicts the cached encoder. The next call describes the table again without replaying the failed batch. After changing the schema, recheck your SQL and call `insertEvents.invalidate(client)` to prepare again on the next batch. Each body includes column names and types so the server can reject a stale encoder. This checks the live schema against the cached writer. It cannot detect every difference from the development schema or a change in a default expression.

Clickbox validates and buffers the entire batch before sending it. Use plain data for nested values. Clickbox snapshots containers before validation. Size batches to fit memory and keep the input unchanged until the call completes. Invalid input produces an `InvalidParameter` with a row index and field path. After dispatch, cancellation, a server error or a lost acknowledgement may leave some or all rows written. Clickbox never retries a write. Check the target before replaying an uncertain batch.
