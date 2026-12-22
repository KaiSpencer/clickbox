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

## Optional filters

A list page or dashboard often has filters that a user can leave empty. Give each one a `Nullable` parameter and let the condition pass when the value is `null`. For a list of values, let an empty array pass. Save this one as `queries/list-activity.sql`.

```sql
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

## What analysis does not prove

The engine describes each query with sample parameter values. It does not validate every possible input, check the rows that the query would return or guarantee the same answer on a different server. Check against the server version, database and settings you deploy to in CI.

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

A computed projection that depends on a parameter can also have a variable name or type. For a precise name, alias it, as in `{id:UInt64} AS id`. To describe a query at runtime with specific samples, call `describe(client, query, undefined, samples)`, or `db.describe(query, samples)` with Effect.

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
| `IN (SELECT …)`, a subquery in `FROM` or a named CTE | Does not run on its own, but can run as part of a scalar subquery |

A subquery that uses a column of the outermost query does not run. A scalar subquery inside an `IN`, `FROM` or CTE still can.

Offline, these read the disposable chDB copy of your schema. With a live database they read your real tables, each time the CLI, the TypeScript mapper or the editor describes the query. The limits above apply, so a check can fail when such a subquery reads too much. [`describe()`](clients.md#effect-client) in your application runs them too, with only the limits of your own client and account.

To check these queries without reading your tables, use `clickbox check --offline`.
