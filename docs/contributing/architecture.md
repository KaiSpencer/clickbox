# Clickbox architecture

[Project spec](project-spec.md) · [Migration design](migration-design.md)

Import ordinary ClickHouse SQL, supply an existing client and get typed results. Clickbox adds tooling without owning the application's database connection. No separate generation command, mandatory analysis artifacts or Clickbox-specific SQL syntax.

## The application boundary

```sql
-- get-stats.sql
SELECT name, count() AS total
FROM events
WHERE workspace_id = {workspaceId:UInt64}
GROUP BY name
```

```ts
import { createClient } from "@clickhouse/client"
import getStats from "./get-stats.sql"

const client = createClient({ url })
const rows = await getStats.run(client, { workspaceId: 42n })
```

The application owns credentials, connection settings and shutdown. Clickbox never closes a borrowed client. The CLI closes connections it creates. Start with the official Node client running under Node. Keep transport details behind a narrow adapter for binding, execution, response metadata and cancellation. Add a second adapter before committing to a public driver interface.

## Packages

These are the packages under `packages/`. The workspace also contains `e2e`, the site and the VS Code extension in `editors/vscode`.

Prefer official ClickHouse packages for SQL parsing, tokenization, type parsing, transport and binary encoding or decoding. Keep Clickbox-specific rules here, including which statements are safe to analyze, how types map to TypeScript and which parameter values are valid. Document any gaps before implementing a replacement.

| Package | Owns | Direct internal dependencies |
| --- | --- | --- |
| `core` | Effect database service, scoped clients, lexer, parser and embedded analysis | None |
| `clickbox` | Public query runtime, native parameters, shared SQL primitives and value codecs | None |
| `clickbox/effect` | Entry point of `clickbox`, not a package: optional service, Layer, typed failures and Effect Schema integration | None |
| `analyzer` | Statement analysis, metadata, diagnostics and source locations | core, migrations, clickbox |
| `mapper` | TypeScript protocol, virtual modules and separate Node loader entry points | core, analyzer, migrations, clickbox |
| `lsp` | The SQL language server: diagnostics, completion, hover and formatting | core, analyzer, clickbox |
| `migrations` | Migration sources, planner, journal and execution | core |
| `cli` | Configuration, commands and `clickbox dev`. | core, analyzer, migrations, mapper, lsp |
| `dev` | `nub run stages`, which publishes staged releases. Not part of a published package and not related to `clickbox dev`. | None |

Publish `clickbox` and `clickbox-cli`. The CLI bundles the mapper and uses Effect 4 internally. The runtime declares Effect as an optional peer for `clickbox/effect`. Keep the root and SQL entry points and their declarations free of Effect. Tooling imports shared primitives through `clickbox/sql`. The reverse dependency is forbidden. Keep the Node preload and loader free of Effect too, since they can run inside unbundled applications. Migration execution must work independently of the analyzer and mapper.

There is one exception. `core` imports [docker.ts](../../packages/clickbox/src/testing/docker.ts) from the source of `clickbox`, because `clickbox/testing` and `clickbox bench` start the same temporary server. The file has to be in `clickbox`, which can't import from the tooling. It uses only Node and has no Effect.

Start with TypeScript. Plain data at package boundaries leaves room to move a measured bottleneck into native code later. No native toolchain is required for the initial design.

## Follow one import

| Stage | Inputs and output | Database access |
| --- | --- | --- |
| Editor or type check | The mapper turns SQL and analysis results into a virtual module with typed parameters, rows and source diagnostics | Embedded chDB by default or explicit live target |
| Node preload or bundler | Turn SQL text into a query value with native parameter information and a run method | None |
| Execution | Bind parameters on the supplied client and decode the returned columns | Application target only |
| Explicit description | Resolve a row schema on demand for an Effect consumer | Application target for result metadata |

**Type checking.** Keep the mapper thin. The analyzer owns statement classification, parameter checks and server metadata. Respect quoted text and comments. Refuse conflicting parameter types, duplicate output names and results whose shape cannot be determined reliably. A failed analysis must produce a diagnostic in the SQL file. Never substitute `any` for a successful result.

The CLI and content mapper run under Node. Nub manages the workspace and registers the Node SQL loader. The mapper reads migrations relative to the project configuration. The ClickHouse lexer checks statement boundaries. The mapper registers discovered paths before parsing file contents so fixing an invalid statement can invalidate the project. It fingerprints the loaded steps and passes that same snapshot to `localAnalysis` from `@clickbox/migrations/local`. The WASM tree limits automatic DDL to supported local tables. The lexer checks inline VALUES because the parser cannot produce an AST for inline INSERT data.

The embedded and HTTP adapters implement `DatabaseShape`. Both use the same migration planner and executor. CLI migrations always use the durable ClickHouse journal. The editor keeps the same journal events in memory for one disposable session, avoiding writes to an internal MergeTree table. After checking the entire snapshot, local analysis runs the original SQL against `Database.chdb`, including literal seeds. It then switches the session to read-only and exposes just `AnalysisEngine`. Replay errors discard the session and identify the failing migration. A project reuses its active session or deterministic migration diagnostic while the migration digest is unchanged. Unknown engine and resource failures remain retryable. Changed migrations start from a fresh database because a read-only session cannot switch back to writable mode. Only enable this for trusted workspaces. One scoped session serves the active project. Switching projects releases it. Known migration paths and a content digest drive invalidation.

Setting `CLICKBOX_URL` selects remote analysis and bypasses embedded migration replay. Use a restricted development connection. Limit analysis to supported metadata operations. Never run writes to determine their shape. Reject unsupported external sources and unsafe expressions before submitting analysis requests. If caching is added, include SQL, schema identity, database, settings, server version and analyzer version. Test saved edits separately from fresh CLI checks.

Sorting key notes in the language server and `check --performance` need tables with data, because ClickHouse reports no index conditions for an empty table. A child process (`probe.ts` in the analyzer) holds a copy of each MergeTree table with one placeholder row. chDB allows one session per process, and the separate process keeps those rows out of analysis. If the process fails, the editor shows no notes and `check` reports that it could not work them out. A table that rejects the placeholder row, or a query that cannot be planned, only loses its own notes. The verdict comes from the index conditions in `EXPLAIN`, never from its granule counts. Plans use sample parameter values and placeholder rows, so `settled.ts` first rejects statements where another value or real rows could change the verdict.

`clickbox explain` (`explain.ts` in the analyzer) reports granule counts from a real server. `EXPLAIN` runs scalar and `IN` subqueries on real rows, so the syntax tree and the engines in `system.tables` are checked first. Anything that could run part of the query is refused, and an unknown table or engine counts as such. Its connection lifts the analysis limit on rows, because ClickHouse applies that to the rows a plan would read.

**Loading.** TypeScript's virtual module disappears at runtime. The Node preload and build plugin initialize `@clickhouse/wasm-parser` and share the analyzer’s AST checks. The generated module passes SQL and parameter types to `query(sql, fields)`. Bundled applications need neither WASM nor the analyzer. Unbundled imports initialize WASM once per process. They must work before the mapper has ever run, with an empty cache and no credentials. A combined build can type check against embedded chDB or an explicit remote target. Nub discovers the mapper through tsconfig and loads its `./register` export. Plain Node uses `node --import clickbox-cli/register consumer.ts`.

**Execution.** Use `@clickhouse/client` and its raw `exec` stream with `RowBinaryWithNamesAndTypes`. Pass parameter values separately. The runtime reads the header across chunk boundaries. `@clickhouse/rowbinary` compiles and caches column readers and streams batches, carrying incomplete rows across chunks. The header is why Clickbox does not use plain RowBinary: it names the columns and types of a result, and lets ClickHouse refuse an insert before it writes a row if the table has changed. JSON was rejected because it loses the order and the duplicate keys of a Map, and needs conversions for `bigint`. `DESCRIBE` has to print types on one line, since the server compares them with the header as text. `query.stream()` yields rows as an async iterable and `db.stream()` exposes the same data as an Effect Stream. `run()` and `db.query()` collect the decoded rows. Check column names and supported types even when there are no rows. Reject incomplete headers and partial rows. RowBinary invokes `@clickhouse/datatype-parser` internally. The mapper and runtime share a recursive [ClickHouse type definition](../types.md) and the analyzer validates DESCRIBE results with Effect Schema. Do not retry uncertain writes.

**Limit of the guarantee.** Without embedded expected metadata, runtime decoding cannot establish that the deployed database still matches the compiler's assumptions. For example, changing a column from UInt32 to UInt64 can change the returned value from number to bigint even when decoding succeeds. Check queries against the intended schema and settings in CI. Test this drift explicitly. Do not promise automatic detection of every mismatch.

## Shared type model and Effect

Preserve database meaning in plain discriminated unions. Keep accepted input, wire representation and decoded value distinct. For UInt64, use an in-range bigint as input, read the unsigned 64-bit binary value and return a bigint. Test overflow and values above JavaScript's safe integer range. Both the compiler and decoder must apply the same mapping rules.

The Effect service borrows the same client through a Layer, delegates to shared operations, forwards interruption through AbortSignal and maps known failures to tagged errors. Keep defects distinct. Do not validate already decoded results a second time on every query.

```ts
const program = Effect.gen(function* () {
  const db = yield* ClickHouse
  const { Row, Params } = yield* db.describe(getStats)
  const rows = yield* db.query(getStats, { workspaceId: 42n })
  return { Row, Params, rows }
})
```

Native parameter types are available from SQL alone. Arbitrary result schemas require metadata. Make description an explicit Effect and keep it off the normal execution path. Return composable structs for decoded application values. Verify their field types against the virtual module's type-only exports. The editor analysis service must never become a production dependency.

## What would change the design?

If the chosen response format loses precision, hides metadata or cannot handle zero rows, test another self-describing format before considering generated artifacts. If safe runtime description requires the full development analyzer, narrow the initial description API. Verify these trade-offs with the [packed consumer tests](testing.md#packed-consumers).
