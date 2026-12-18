# Clickbox

[![CI](https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KaiSpencer/clickbox/actions/workflows/ci.yml)

Local proof of concept for typed ClickHouse SQL imports on Node.js. Start with [the SQL](e2e/queries/get_events.sql), [the Promise example](e2e/promise.ts) and [the Effect comparison](e2e/consumer.ts).

See the [editor guide](docs/editor.md) for optional VS Code setup, SQL completions, quick fixes and TypeScript result hints. The [summary example](e2e/queries/event_summary.sql) combines a CTE, a join and aggregates.

## Run the proof

Use [Nub](https://nubjs.com/) 0.11.4 for the workspace and Node 24+ with npm for the mapper and CLI. Run the full suite from the repository root with Docker running or `CLICKBOX_E2E_URL` set to a disposable ClickHouse server.

```sh
nub install --frozen-lockfile
nub run check
nub run test
```

Workspace installation builds the CLI and TypeScript mapper automatically. After editing tooling source, run `nub run build:tools` and restart active editor services. SQL edits require no build or code generation.

GitHub Actions runs three jobs in parallel on pull requests and pushes to `main`. The [required `CI` check](https://github.com/KaiSpencer/clickbox/rules/29905818) passes only when checks, unit and integration tests, and ClickHouse E2E tests all succeed.

To reproduce a failed step, use Node 24 with `CLICKBOX_URL` and `CLICKBOX_E2E_URL` unset. Run the frozen install above, then run the command shown in the failed step. CI uses Ubuntu ARM64 because the Linux x64 chDB binary exceeds Nub 0.11.4’s 512 MiB extraction limit.

See the [testing guide](docs/testing.md) for the Vitest projects. For a single suite, use `nub run test:unit`, `nub run test:integration` or `nub run test:e2e`. Only E2E requires a server. The integration suite includes the offline SQL compiler check.

With `CLICKBOX_URL` unset, TypeScript starts the Node mapper. It reads `migrations/` beside the project tsconfig, uses the ClickHouse lexer to identify statements and parses table definitions with [ClickHouse’s experimental WASM parser](https://github.com/ClickHouse/clickhouse-parser). The parser is pinned to a Git revision and its trusted prepare script compiles the JS bindings on install. Node may print a WASI warning.

The mapper applies supported migration files, including literal seeds, through the same runner as the CLI in a temporary native chDB session. It switches the session to read-only before describing queries. Rebuilding a project replays its seeds in a fresh database. No generated files are needed. The native library is a large, platform-specific tooling dependency. Only enable TypeScript external code for trusted projects.

## Run only the ClickHouse E2E tests

```sh
nub run test:e2e
```

With Docker running, the command starts or reuses the Compose fixture and waits for ClickHouse to be healthy. It leaves the service running for repeated tests and manual inspection. Stop it with `docker compose -f e2e/compose.yaml stop`.

The E2E suite uses a unique database for each scenario. It compares embedded inference with server metadata and executes a standalone Promise bundle. It checks compiler failures before and after schema changes, applies the seed once, runs both APIs and simulates an incomplete migration journal. It drops only its generated databases on exit.

To use a native ClickHouse server instead, set `CLICKBOX_E2E_URL` to a disposable server's HTTP origin, including credentials. This skips Docker entirely. The test account needs permission to create and drop test databases. The CLI and mapper use a separate `CLICKBOX_URL` including the target database.

## Inspect the example manually

With the Compose service running, use its pre-created example database. Setting `CLICKBOX_URL` selects live analysis instead of local migrations for processes that inherit it. The migration CLI always requires a target. Keep credentials out of tsconfig.

```sh
(
export CLICKBOX_URL=http://default:clickbox@127.0.0.1:18123/clickbox_test
nub run clickbox migrate plan e2e/migrations
nub run clickbox migrate apply e2e/migrations
nub run check:sql
(cd e2e && nub consumer.ts)
)
docker compose -f e2e/compose.yaml stop
```

Nub loads `@clickbox/mapper/register` from the content mapper configuration in the example tsconfig. Plain Node can run the same example with `node --import @clickbox/mapper/register consumer.ts` from `e2e/`.

TypeScript launches [the mapper](packages/mapper/src/server.ts) to describe SELECTs against the configured database. Only enable external code for trusted projects. [The Node loader](packages/mapper/src/index.ts) independently imports the SQL without analysis or generated files. [The runtime](packages/clickbox/src/index.ts) reads names and types from the actual response. It cannot detect all differences between analysis and deployment schemas.

## Counting events

Save [get-stats.sql](e2e/queries/get-stats.sql) alongside your other queries.

```sql
SELECT name, count() AS total
FROM events
WHERE workspace_id = {workspaceId:UInt64}
GROUP BY name
ORDER BY name
```

```ts
import getStats from "./queries/get-stats.sql";

const rows = await getStats.run(client, { workspaceId: 7n });
// Array<{ name: string; total: bigint }>
```

Give each directly projected aggregate an alias, such as `count(*) AS total`. ClickHouse returns a UInt64 count, so both the Promise and Effect APIs return a bigint. [Order by the alias](e2e/queries/ranked-events.sql) to show the largest groups first. When no events match, the grouped query returns an empty array and the [standalone count](e2e/queries/count-events.sql) returns one row with `total: 0n` under the default settings.

## Deliberate limits

- Use trusted SQL and a disposable server. The SQL recognizer supports SELECTs with table aliases, nonrecursive subquery CTEs, aliased derived tables, INNER and LEFT joins, equality predicates joined with AND, grouping, ordering and [selected functions](packages/analyzer/src/query.ts). Give projected parameters explicit aliases, for example `SELECT {p:String} AS label FROM events`. ClickHouse can otherwise derive a different column name for each value. It is not a security boundary. Supported values are UTF-8 String, signed and unsigned 8/16/32/64-bit integers and Float64. Both 64-bit integer types map to bigint. Smaller integers and Float64 map to number. Invalid UTF-8 fails decoding. Use `getEvents.stream(client, params)` with `for await` or `db.stream(getEvents, params)` with Effect Stream for incremental results. `run()` and `db.query()` collect all decoded rows into an array.
- The [migration runner](packages/migrations/src/index.ts) expects one writer and timestamped folders containing numbered CREATE TABLE or INSERT files. Share one `Migrator.layer` per runner to serialize inspection and application. Serialize independent runners and CLI processes externally. An unresolved attempt blocks replay. Recreate the disposable fixture if recovery is needed.
- Both CLI migrations and automatic replay validate the complete source before dispatch. They accept simple unqualified MergeTree and Memory tables and literal INSERT VALUES. Unsupported migrations fail with a diagnostic. Use `CLICKBOX_URL` with an already migrated database for other schemas. The temporary session provides no resource or filesystem sandbox. Keep seeds small and check against the target server in CI.
- Syntax errors use parser spans. Other failures can cover the whole query. Saved edits to known migrations refresh the mapper. Restart TypeScript after adding migration files or changing a remote schema. The [POC 1 plan](docs/poc-1.md) tracks wider SQL support and distribution work.

## Describing queries and handling failures

Within an Effect program, `yield* db.describe(getEvents)` returns `Row` and `Params` as composable Effect Schema structs. This makes one read-only metadata request against the borrowed client. Ordinary execution skips this request. Schema drift can still change the runtime values.

Promise and Effect use the same error tags. Handle `InvalidParameter`, `DatabaseRejected`, `TransportError`, `UnsupportedType` and `MalformedResponse` with `isQueryError` in Promise code or `Effect.catchTag` in Effect code.

## Effect boundary

`packages/clickbox` is the deployed Promise runtime. The tooling imports shared type checks from `clickbox/sql`. The loader and analyzer use the ClickHouse WASM parser to extract parameters. Bundles contain the SQL and parameter types, and use the official ClickHouse client and RowBinary reader at execution time. The other direction is forbidden. The Node loader stays Effect-free because it also runs inside unbundled applications.

`nub run check:lint` uses Oxlint overrides to reject runtime imports of Effect or tooling, async functions in Effect packages, and Effect runners inside library operations. Keep Promise adapters at the driver and plugin boundaries. The CLI and mapper server run composed programs. Vitest runs scoped tests through `@effect/vitest`. Pure migration decisions return typed Results.

These checks cover conventional import and call syntax. They cannot prove a transitive dependency is absent. The E2E test also inspects Rolldown’s actual Promise bundle inputs and executes the artifact outside the workspace.

## Editor support

Use Go to Definition on a typed result property or parameter in TypeScript to jump to its declaration in SQL. Hover over an explicit output name or parameter in SQL to see its type. The existing content mapper supplies these links in memory. No Clickbox language server or code generation command is required. For SQL completion, table hovers, diagnostics, formatting and Go to Definition into local migrations, use the optional [VS Code extension](editors/vscode) or run `clickbox lsp` from an LSP client. See [editor setup and limits](docs/editor.md).
