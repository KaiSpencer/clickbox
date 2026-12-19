# Native SQL analysis

Clickbox asks ClickHouse or embedded chDB for the names and types of a SELECT using `DESCRIBE TABLE (…)`. New built-in functions can work as soon as the selected engine understands them. For example, this query combines a window, a literal filter and an array parameter.

```sql
SELECT account_id, argMax(status, created_at) AS latest
FROM events
PREWHERE account_id IN {ids:Array(UInt64)}
GROUP BY account_id
QUALIFY row_number() OVER (ORDER BY max(created_at) DESC) <= 10
```

The WASM parser must be able to represent the statement. The loader and checker walk the whole tree for native parameters, conflicting declarations, external sources, output clauses and settings. Keep one statement per file. Clickbox owns the wire format. Give duplicate columns unique aliases. RowBinary returns the data rows only, with no separate totals or extremes blocks. Unaliased aggregates work, though ClickHouse can normalize their names, for example `COUNT(*)` becomes `count()`.

The engine describes the query with sample parameters. It doesn't validate every input value, run the query against all your data or guarantee the same answer on a different server. Check against the intended version, database and settings in CI. The [INSERT contracts](testing.md#supported-cases) remain deliberately narrow.

## Use an existing schema offline

With a trusted SQL export in dependency order, run these commands from the package that imports SQL.

```sh
export CLICKBOX_SCHEMA=schema.sql
npx clickbox check --offline queries
npx tsrs --noEmit --runExternalCode
```

The path is relative to the project config. Keep the snapshot outside your query glob. This replaces migration replay for analysis only. It needs no migration journal, project ID or seed data. The mapper watches the file and rebuilds a fresh session when its contents change. A live mapper connection via `CLICKBOX_URL` takes precedence. The CLI uses the mode you choose.

Use local, unqualified CREATE TABLE definitions with explicit columns, Memory or common local MergeTree engines, and ordinary CREATE VIEW statements. Partition keys, codecs, defaults and computed columns can be included. Remove cluster clauses, UUIDs and storage settings other than numeric index_granularity. For example, run `SHOW CREATE TABLE events` in your SQL client, copy the definition, remove the database prefix and review the engine and any credentials before saving it. For a distributed deployment, export the underlying local table and use the application-facing name. This models columns only, without replication or routing. The complete file is checked before loading. The session switches to read-only before describing application queries. Migration adoption and deployment still use their own checks.

## Analysis environment

Only run the compiler, editor and CLI directly in trusted workspaces. A parser check cannot isolate native code or make a live server safe. Metadata analysis can evaluate constant expressions and resolve views. Use a restricted development account with access to the intended tables and system.functions, server-side resource limits, and no external access. The analyzer requests a five-second execution limit, two threads, one million input rows, 64 MiB of input, 512 MiB of memory and 50,000 output rows. Engine limits are best effort. Live analysis checks for installed user-defined functions once per connection. Clickbox rejects direct calls to those functions, selected sensitive built-ins, dynamic table names and external table functions. Local generators such as numbers are allowed.

For an isolated offline check from a trusted Clickbox checkout, build the CLI and mount only the input SQL.

```sh
nub run pack:packages
sh scripts/isolated-check.sh /path/to/schema.sql /path/to/queries
```

The Docker build installs the packed CLI and dependencies before mounting inputs. The check runs as a non-root user with networking disabled, no application credentials, read-only mounts, a temporary filesystem and CPU, memory and process limits. Provide a dedicated query directory containing only SQL and no secrets. This checks SQL only. It does not run the application's TypeScript configuration.

## Parameters and settings

```sh
export CLICKBOX_JOIN_USE_NULLS=1
export CLICKBOX_SAMPLES='{"col":"id","position":"1"}'
```

- Use the same join setting (0 or 1) when checking, compiling and loading imports. The bundle captures it at build time. The default for imports and analysis is 0, which overrides a client profile that sets 1. A raw query factory keeps the client setting unless explicitly configured.
- Samples are native textual values keyed by parameter name across the project. They are used for analysis and never bundled. Pick unique names for unrelated values and use non-sensitive examples. Restart editor tooling after changing the environment.
- `SELECT {col:Identifier} FROM events` needs a representative simple column name. Authorize the selected column before passing it in, since any accessible column in scope may be selected. Its parameter is a string and its result is `Record<string, unknown>`. Computed projections depending on parameters can also have variable names or types. For precise names, alias direct parameter projections such as `{id:UInt64} AS id`. An explicit describe can receive samples via `describe(client, query, undefined, samples)` or `db.describe(query, samples)` in Effect.

## Catch schema drift

```ts
import { expectResult } from "clickbox";
import events from "./queries/events.sql";

const checked = expectResult(events, { id: "UInt64", name: "String" });
const rows = await checked.run(client, { workspaceId: 42n });
```

The optional contract compares column names and types to the actual binary header before returning any rows, even on an empty stream. A mismatch fails with MalformedResponse. It costs no extra request and works with both adapters. Use independently reviewed expectations. Describing a changed server at runtime and immediately accepting its types cannot catch drift from a previous build.

## Regression coverage

The [native corpus](../e2e/native/corpus.ts) checks individual reads against chDB, TypeScript imports and real servers. The [workload notes](../e2e/native/SOURCES.md) identify the upstream revisions, adaptations and licenses. ClickBench and OpenTelemetry include upstream SQL. The PostHog, Langfuse and Grafana scenarios are independently written reductions of application patterns. Small synthetic seeds exercise query behavior. In particular, the high-offset ClickBench queries test empty results and column metadata.

The dashboard interval example returns DateTime64(9) on embedded ClickHouse 26.11 and DateTime on servers 26.3 and 26.8. Both map to TypeScript strings. Specify the desired precision explicitly if the wire contract must match across engines.

See [testing](testing.md#native-differential-tests) for the run commands, comparison rules and procedure for adding fixtures.
