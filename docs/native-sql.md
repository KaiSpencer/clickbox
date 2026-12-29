# Native SQL analysis

Clickbox does not reimplement ClickHouse SQL. It asks ClickHouse, or embedded chDB when you work offline, for the names and types of each `SELECT` using `DESCRIBE TABLE (…)`. A new built-in function works as soon as the engine you check against understands it.

For example, this query combines a window function, a `PREWHERE` filter and an array parameter, and needs no special support.

```sql
SELECT account_id, argMax(status, created_at) AS latest
FROM events
PREWHERE account_id IN {ids:Array(UInt64)}
GROUP BY account_id
QUALIFY row_number() OVER (ORDER BY max(created_at) DESC) <= 10
```

## What a query file can contain

- **One statement per file.** Clickbox owns the wire format and query settings, so `FORMAT`, `SETTINGS` and `INTO OUTFILE` clauses are rejected.
- **Native parameters.** Write `{name:Type}`. A parameter used twice must declare the same type each time.
- **Unique column names.** Give duplicate columns distinct aliases. Unaliased aggregates work, though ClickHouse can normalize their names, for example `COUNT(*)` becomes `count()`.
- **Data rows only.** Results carry no separate totals or extremes blocks.

Joins, windows, CTEs, unions and parametric aggregates are all described by the engine. Writes are deliberately narrower. See [inserts](inserts.md) for the two supported forms.

Clickbox rejects user-defined functions and selected sensitive built-ins, whether called directly or by name, as in `* APPLY(sleep)` and `arrayMap(sleep, xs)`. A column can share a name with one of these functions, but not as the first of several arguments to a function like `arrayMap`. It also rejects dynamic table names and external table functions. Local generators such as `numbers` are allowed.

## Dictionaries

A query can look values up in a [dictionary that your migrations create](migration-reference.md#dictionaries):

```sql
SELECT id, dictGet('countries', 'name', country) AS country_name
FROM orders
WHERE dictHas('countries', country)
```

`dictGet`, `dictGetOrDefault`, `dictGetOrNull`, `dictHas` and the forms with a type, such as `dictGetString`, get their types from the definition of the dictionary. Offline analysis uses an empty dictionary and never contacts the source. With a live database, the dictionary must exist there. ClickHouse converts a key to its type only when the query runs, so Clickbox does not report one that cannot be converted, such as an array for a `UInt64` key.

Write the names of the dictionary and the attribute in single quotes, without the database. A parameter or an expression there is an error, because Clickbox could not know the type.

The key can be a parameter, as in `dictGet('countries', 'name', {code:String}) AS name`. The alias is needed, because the name of the column would otherwise contain the value. Inside another expression, as in `upper(dictGet('countries', 'name', country))`, the key must be a column, a tuple with a column, or a column in `lower`, `upper`, `concat`, `CAST`, `toString`, `toDate`, `toDateTime`, `toUUID` or `toInt8` to `toUInt64`. An alias or a lambda parameter in the query must not have the same name. With any other key, or for a subquery with a lookup, the row type is `Record<string, unknown>`: a stored value could then decide the type, as in `toDateTime(0, dictGet('users', 'time_zone', 1))`. ClickHouse also runs a lookup with a constant key while it describes the query. Offline it gets an empty value, so `toDate(dictGet('users', 'birthday', 1))` fails if `birthday` is a `String`. Declare the attribute as a `Date` instead.

## Optional filters

A list page or dashboard often has filters that a user can leave empty. Give each one a `Nullable` parameter and let the condition pass when the value is `null`. For a list of values, let an empty array pass. Save this one as `queries/list-activity.sql`.

```sql Run
SELECT user_id, occurred_at, action
FROM activity
WHERE workspace_id = {workspaceId:UInt64}
  AND ({userId:Nullable(UInt64)} IS NULL OR user_id = {userId:Nullable(UInt64)})
  AND ({from:Nullable(DateTime)} IS NULL OR occurred_at >= {from:Nullable(DateTime)})
  AND (empty({actions:Array(String)}) OR action IN {actions:Array(String)})
ORDER BY occurred_at DESC
```

```ts
import listActivity from "./queries/list-activity.sql";

const rows = await listActivity.run(client, {
  workspaceId: 42n,
  userId: 7n,
  from: null, // no filter
  actions: [], // no filter
});
```

ClickHouse puts the values in before it plans the query, so a filter with a value can use the sorting key, partitions and skipping indexes, as a fixed condition can. A filter without one is always true and excludes no rows.

> [!WARNING]
> Other ways to write the filter can stop ClickHouse using the sorting key for that column, so it may read many more rows. Avoid these:
>
> - `user_id = coalesce({userId:Nullable(UInt64)}, user_id)`
> - `ifNull(user_id = {userId:Nullable(UInt64)}, 1)`
> - `if({tag:Nullable(String)} IS NULL, 1, tag = {tag:Nullable(String)})`, when `tag` is a `LowCardinality` column

Pass every parameter, even when it is `null`. A missing one is a type error, and fails with `InvalidParameter` at runtime, so a forgotten filter can't silently return more rows.

### Filter for missing values

`null` means "no filter", so it can't also mean "rows where the column is `NULL`". Add a separate `Bool` parameter for that. Here `country` is a `Nullable(String)` column.

```sql
SELECT id, country
FROM events
WHERE workspace_id = {workspaceId:UInt64}
  AND ({country:Nullable(String)} IS NULL OR country = {country:Nullable(String)})
  AND (NOT {countryMissing:Bool} OR country IS NULL)
ORDER BY id
```

Set `countryMissing` to `true` and `country` to `null` to get only the rows without a country.

## Let the caller choose the sort order

A column name can't be an ordinary parameter. Name the orders that you offer in an [`Enum` parameter](types.md#enum-parameters) and give each one a line in `ORDER BY`. The last line is the default order. Save this one as `queries/sort-activity.sql`.

```sql Run
WITH {sort:Enum('newest', 'oldest', 'user')} AS sort_by
SELECT user_id, occurred_at, action
FROM activity
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY
  if(sort_by = 'oldest', occurred_at, defaultValueOfArgumentType(occurred_at)) ASC,
  if(sort_by = 'user', user_id, defaultValueOfArgumentType(user_id)) ASC,
  occurred_at DESC
LIMIT {size:UInt32}
```

```ts
import sortActivity from "./queries/sort-activity.sql";

const rows = await sortActivity.run(client, {
  workspaceId: 42n,
  sort: "newest", // "newest" | "oldest" | "user"
  size: 50,
});
```

Only the `if` that matches the choice sorts the rows. The others have the same value in every row. The last line sorts the rows for `newest`, and decides the order of rows that are equal for the other choices.

ClickHouse puts the choice in before it plans the query, so it can use the sorting key. Put the order that you use most in the last line. If the table is sorted by `(workspace_id, occurred_at)`, `newest` then stops at the first rows, like a plain `ORDER BY occurred_at DESC`. `oldest` follows the key too, but can read more rows, because other lines come after it.

> [!WARNING]
> Keep `defaultValueOfArgumentType(…)`. With `NULL` in its place, or a `CASE` without an `ELSE`, the query returns the same rows, but that line can't use the sorting key. When it is the chosen one, ClickHouse reads and sorts every row that matches the filter.

Give the alias a name that no column has. Here `sort_by` would hide a column called `sort_by`.

### Choose a column and a direction

To offer several columns in both directions, use two parameters and a line for each pair. The last line covers `occurred_at` with `desc`.

```sql Run
WITH
  {sort:Enum('occurred_at', 'user_id')} AS sort_by,
  {dir:Enum('asc', 'desc')} AS sort_dir
SELECT user_id, occurred_at, action
FROM activity
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY
  if(sort_by = 'occurred_at' AND sort_dir = 'asc', occurred_at, defaultValueOfArgumentType(occurred_at)) ASC,
  if(sort_by = 'user_id' AND sort_dir = 'asc', user_id, defaultValueOfArgumentType(user_id)) ASC,
  if(sort_by = 'user_id' AND sort_dir = 'desc', user_id, defaultValueOfArgumentType(user_id)) DESC,
  occurred_at DESC
LIMIT {size:UInt32}
```

### How each choice is checked

ClickHouse ignores the branch of an `if`, `multiIf` or `CASE WHEN` that a parameter rules out, even when it names a column that doesn't exist. When an `Enum` or `Bool` parameter, or a `Nullable` one, decides the branch, Clickbox checks the query with each value. An error names the values that cause it.

```text
queries/sort-activity.sql error CB1003 UNKNOWN_IDENTIFIER occured_at when sort is "oldest"
```

- **Up to 64 combinations.** The number of values for each parameter is multiplied, so six `Bool` parameters that decide branches reach the limit. Names that the query treats alike count once. Above the limit, Clickbox reports an error and checks nothing. Use fewer of these parameters in the query, or split it.
- **Misspelled names.** Comparing an `Enum` parameter with a name that it doesn't list, such as `sort_by = 'newst'`, is an error. Clickbox doesn't check this where a subquery or a later part of a `UNION` has its own `FROM` and uses a name from the first `WITH`, because its table could have a column of that name.
- **Other types aren't checked this way.** A branch that depends on a `String`, a number or an array is described with one sample value, so a mistake in the other branch can go unnoticed.
- **Samples aren't mistakes.** A branch that uses another parameter, or a subquery that stands for a value, can fail only because the sample for it doesn't fit, such as `toDate({day:String})` with empty text. Clickbox tries a few other samples, and doesn't report an error about a value or a type that a sample could still explain. The exception is the combination that has your samples for these parameters, or `false` and the first `Enum` name without them. It needs samples that work. An unknown column, table or function is still reported, unless the sample stops ClickHouse before it gets there. So is an unknown field such as `event.status`, unless a parameter without a sample decides which fields exist, as in `JSONExtract(payload, {schema:String}) AS event`. Add a realistic value for the parameter to [`CLICKBOX_SAMPLES`](#parameters-and-settings) to have every error in that branch reported.
- **Slow subqueries aren't mistakes.** Clickbox doesn't report a branch that reaches the [limits on analysis](#analysis-environment).

## What analysis does not prove

The engine describes each query with sample parameter values, and with [each value that decides a branch](#how-each-choice-is-checked). It does not validate every possible input, check the rows that the query would return or guarantee the same answer on a different server. Check against the server version, database and settings you deploy to in CI.

Offline analysis embeds chDB 3.6.0, which is ClickHouse 26.11. See the [supported server versions](getting-started.md#clickhouse-compatibility). Engines can disagree on a detail. For example, an interval expression can return `DateTime64(9)` on one version and `DateTime` on another. Both map to a TypeScript `string`, so cast to the precision you want when the exact wire type matters.

## Parameters and settings

Two environment variables adjust analysis.

```sh
export CLICKBOX_JOIN_USE_NULLS=1
export CLICKBOX_SAMPLES='{"col":"id","position":"1"}'
```

- **`CLICKBOX_JOIN_USE_NULLS`** sets `join_use_nulls` to 0 or 1. Use the same value when checking, compiling and loading imports, because a bundle captures it at build time. The default is 0, which overrides a client profile that sets 1. A query built with the [`query` factory](clients.md#without-a-sql-import) keeps the client's setting unless you pass `joinUseNulls`.
- **`CLICKBOX_SAMPLES`** supplies sample values, as ClickHouse text, keyed by parameter name across the project. They are used for analysis only and are never bundled. Pick distinct names for unrelated values and use non-sensitive examples.

Restart your editor tooling after changing either variable.

### Identifier parameters

`SELECT {col:Identifier} FROM events` needs a representative column name as its sample. The parameter is a `string` and the result is `Record<string, unknown>`, because the selected column decides the row type.

Authorize the column before you pass it in. Any column in scope that the account can read may be selected. The parameter cannot name a function, as in `arrayMap({f:Identifier}, xs)`.

A computed projection that depends on a parameter can also have a variable name or type, so its rows are `Record<string, unknown>` too. This includes a projection that uses a name the query gives to a parameter, or to an expression with one, in `WITH`, `ARRAY JOIN`, `WHERE` or a subquery. The name of a column counts too, if the query also uses it for such an expression. Using that name only in `WHERE` or `ORDER BY` keeps the exact row type. Clickbox does not notice a parameter behind a scalar subquery, as in `tupleElement(t, ifNull((SELECT 2 WHERE {all:Bool}), 1))`, so do not let one decide a type. For a precise name, alias it, as in `{id:UInt64} AS id`. To describe a query at runtime with specific samples, call `describe(client, query, undefined, samples)`, or `db.describe(query, samples)` with Effect.

## Catch schema drift

Type checking uses your development schema. To make a query fail loudly when the deployed schema differs, attach a result contract.

```ts Promise
import { expectResult } from "clickbox";
import events from "./queries/events.sql";

const checked = expectResult(events, { id: "UInt64", name: "String" });
const rows = await checked.run(client, { workspaceId: 42n });
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import { expectResult } from "clickbox";
import events from "./queries/events.sql";

const checked = expectResult(events, { id: "UInt64", name: "String" });
const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(checked, { workspaceId: 42n });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
```

The contract compares the column names and types in the binary response header with your expectation before any row is returned, even for an empty result. A mismatch fails with `MalformedResponse`. It costs no extra request and works with both clients.

Write the expectation by hand or review it independently. Describing a changed server at runtime and accepting whatever it returns cannot catch drift from the build you shipped.

## Analysis environment

Run the compiler, editor tooling and CLI directly only in workspaces you trust. Parsing a statement cannot isolate native code or make a live server safe, and describing a query can evaluate constant expressions, run scalar subqueries and resolve views.

For live analysis, use a restricted development account with

- access to the tables your queries read and to `system.functions`
- server-side resource limits
- no access to external sources.

For each description the analyzer requests a five-second execution limit, two threads, one million input rows, 64 MiB of input, 512 MiB of memory and 50,000 output rows. Engine limits are best effort. Live analysis also checks once per connection for installed user-defined functions.

To check untrusted SQL, run the CLI in a container with networking disabled, a non-root user, read-only mounts and CPU and memory limits, and mount only the SQL files. `clickbox check` with [explicit paths](checks.md#which-files-are-checked) needs no TypeScript configuration.

### What describing a query reads

ClickHouse does not run the query itself, but it can run some subqueries to work out the types.

| In the query | While describing |
| --- | --- |
| Scalar subquery, such as `(SELECT max(id) FROM events)`, including one in `WITH` that the query uses | Runs, and reads the rows it needs |
| `EXISTS (SELECT …)` | Runs, and reads the rows it needs |
| `dictGet(…)` and similar functions with a key that uses no column | Runs, and loads the dictionary if needed |
| `IN (SELECT …)`, a subquery in `FROM` or a named CTE | Does not run on its own, but can run as part of a scalar subquery |

A subquery that uses a column of the outermost query does not run. A scalar subquery inside an `IN`, `FROM` or CTE still can.

Offline, these read the disposable chDB copy of your schema. With a live database they read your real tables, each time the CLI, the TypeScript mapper or the editor describes the query. The limits above apply, so a check can fail when such a subquery reads too much. [`describe()`](clients.md#effect-client) in your application runs them too, with only the limits of your own client and account.

To check these queries without reading your tables, use `clickbox check --offline`.
