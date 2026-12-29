# ClickHouse types

Every ClickHouse type maps to one TypeScript type, whether you use the Promise or the Effect client. The SQL type controls how [typed SQL imports](imports.md) validate inputs, bind native parameters and decode binary results. The same parameter types, except `Enum`, work in [single-row inserts](inserts.md#insert-one-row) with matching column types.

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
| Enum('a', 'b'), Enum8, Enum16 | `"a" \| "b"` | [Parameters only](#enum-parameters). Results are `string`. |
| Array(T) | `ReadonlyArray<T>` | Dense arrays, including empty and nested arrays |
| Tuple(A, B) | `readonly [A, B]` | Exact positional arity |
| Tuple(x A, y B) | `{ readonly x: A; readonly y: B }` | All fields named, unique simple identifiers, exact keys |
| Map(K, V) | `ReadonlyArray<readonly [K, V]>` | Ordered entries with duplicates. Keys can be String, UUID or a supported integer. |

Use `as const` for tuple literals stored in variables. Map values are arrays of entries because a JavaScript `Map` would discard repeated keys. The [example query](../e2e/queries/types.sql) and its [expected values](../e2e/compatibility/types.ts) show the parameter syntax for every type.

## Enum parameters

Declare a parameter as an `Enum` to accept only the names you list.

```sql Run
SELECT user_id, occurred_at
FROM activity
WHERE workspace_id = {workspaceId:UInt64}
  AND action = {action:Enum('signup', 'purchase')}
```

> [!WARNING]
> Other clients compare an `Enum` parameter with an `Enum` column by number, not by name. If you also run the file elsewhere, give each name the number it has in the column, as in `Enum8('open' = 1, 'closed' = 2)`. Otherwise the query can return the wrong rows without an error.

`action` has the type `"signup" | "purchase"`, and any other value fails with `InvalidParameter` before a request is sent. The column can be an `Enum`, a `String` or a `LowCardinality(String)`. For a column of another type, such as a `Bool` or a `Date`, ClickHouse reads the name as a value of that type, or fails if it can't. `Nullable(Enum(…))` and `Array(Enum(…))` work too, but not an `Enum` inside a `Tuple` or `Map`.

SQL imports pass the value on as text, so it always matches by name. For example, `{action:Enum('signup', 'purchase')}` becomes `CAST({action:Enum('signup', 'purchase')} AS String)`. The numbers in the declaration have no effect, and a selected parameter is a `String` in the row.

If you list a name that an `Enum` column doesn't have, ClickHouse either treats it as a value that no row has, or fails with `Unknown element`. Which one you get depends on the ClickHouse version, the operator and the column.

Some SQL would mean something else for text than for an `Enum`. For example, `<` compares an `Enum` by number, and `CAST(… AS Int8)` returns the number. Clickbox accepts these forms and reports an error for anything else.

| Use | Forms |
|---|---|
| Compare with a column | `column = {p}`, `column != {p}`, `column IN {p}`, `column IN ({p}, 'other')` |
| Search an array column | `has(column, {p})`, `hasAny(column, {p})`, `hasAll(column, {p})` |
| Choose what the query does | `{p} = 'name'`, `{p} IN ('name', 'other')`, `has({p}, 'name')`, `CASE {p} WHEN 'name' THEN …` |
| Skip an empty filter | `{p} IS NULL`, and `empty({p})` or `length({p})` for an array parameter |
| Return the value | `SELECT {p} AS name` in the outer query |

Comparing the parameter with a name that it doesn't list is an error, because the comparison could never match. To let a caller choose the sort order, see [sorting](native-sql.md#let-the-caller-choose-the-sort-order).

You can name the parameter first, as in `WITH {p:Enum('signup', 'purchase')} AS sort`, and use `sort` in the same places.

To match a column against an array parameter, use `column IN {p}`. Clickbox refuses `has({p}, column)` and `CASE column WHEN {p}`, because ClickHouse can miss matching rows in an `Enum` column. For the same reason, use `hasAny(array, [{p}])` instead of `has()` if the array is a constant `Enum` array in the query and not a stored column.

For anything else, convert the parameter to text first with `toString({action:Enum('signup', 'purchase')})`. For an array, use `CAST({actions:Array(Enum('signup', 'purchase'))} AS Array(String))`.

A name can't be a number, such as `'1'`, `'2.5'` or `'E1'`, because ClickHouse can match it with a number in the column. Use a `String` or integer parameter for those.

`INSERT` statements don't support `Enum` parameters or columns yet.

## Precision and time zones

SQL imports bind timestamps in UTC even when the session uses another zone. ClickHouse may report an unqualified timestamp projected from a parameter with an explicit UTC zone. Clickbox binds the input in UTC and casts to the declared zone, preserving both occurrences of a repeated local time during daylight saving changes. DateTime64 supports scales 0–9 and defaults to 3. Clickbox uses whole seconds and an independent fractional part so pre-epoch instants retain their precision.

Date spans 1970-01-01 through 2149-06-06. Date32 spans 1900-01-01 through 2299-12-31. DateTime spans the unsigned 32-bit Unix seconds range. DateTime64 starts in 1900 and runs through 2299, with scale 9 ending at 2262-04-11T23:47:16.854775807Z.

Decimal precision ranges from 1 to 76, with scale from zero through precision. Width aliases use precisions 9, 18, 38 and 76 respectively. Bind `"1.2"` for Decimal(9, 2) and read `"1.20"`. Numbers, exponents, overflow and extra fractional digits fail validation.

## Limits

- For Decimal inside Array, Tuple or Map, SQL imports bind the decimal leaves as strings and use a native CAST to the declared type. For example, `{prices:Array(Decimal(18, 2))}` becomes `CAST({prices:Array(String)} AS Array(Decimal(18, 2)))`. The imported query’s `.sql` shows the executable SQL. Its `.params` retains the declared types. The low-level query and command factories reject raw statements whose declared parameters need these conversions. Use a SQL import for those statements.
- Use Array(Nullable(T)) for optional elements. Nullable cannot surround a container, another Nullable or LowCardinality. Types can be nested up to 32 levels.
- The analyzer rejects unsupported bindings before execution. `INSERT` columns must match the complete declared type, including wrappers, tuple names and time zone. Whitespace and equivalent Decimal aliases are normalized.
- Results are read as `RowBinaryWithNamesAndTypes`, which preserves duplicate map keys and exact decimals. JSON formats cannot.
- Parameters are limited to the types in the table above, plus `Identifier` for a simple column name. Result decoding additionally supports 128/256-bit integers as bigint, IPv4 and IPv6 as text, Enum labels as strings, FixedString as Uint8Array (including NUL padding), Point as a readonly number pair, and LowCardinality(String) map keys.
- Other results with an available RowBinary reader, including Dynamic, plain JSON and Variant, use `unknown` for that field. Narrow the decoded value before use. Plain JSON uses a Map of flattened paths, and so does JSON with only limits or `SKIP`, such as `JSON(max_dynamic_paths = 8, SKIP debug)`. These opaque values use the upstream reader directly. Inside Dynamic, JSON and Variant a timestamp can be a Date, a decimal a bigint and scale pair, and a string can use replacement characters for invalid UTF-8. Project a value to a concrete supported type when those distinctions matter. JSON with typed paths, unsupported map layouts and results without a safe binary reader require an explicit projection to a supported type. [Native analysis](native-sql.md) explains dynamic rows and optional schema checks.

## Writing values

The same rules apply to rows you write. See [inserts](inserts.md) for single-row and bulk inserts.
