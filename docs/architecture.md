# Clickbox architecture

[Project spec](project-spec.md) · [Migration design](migrations.md) · [POC 1](poc-1.md)

**Design direction, pending POC evidence.** Import ordinary ClickHouse SQL, supply an existing client and get typed results. Clickbox adds tooling without owning the application's database connection. No separate generation command, mandatory analysis artifacts or Clickbox-specific SQL syntax.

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

The application owns credentials, connection settings and shutdown. Clickbox never closes a borrowed client. The CLI closes connections it creates. Start with the official Node client running under Bun. Keep transport details behind a narrow adapter for binding, execution, response metadata and cancellation. Add a second adapter before committing to a public driver interface.

## Seven workspace packages

| Package | Owns | Direct internal dependencies |
| --- | --- | --- |
| `core` | Plain ClickHouse type descriptions, native parameter parsing, value codecs and errors | None |
| `clickbox` | Public query runtime, official client adapter, execution and response decoding | core |
| `effect` | Optional service, Layer, typed failures and Effect Schema integration | core, clickbox |
| `analyzer` | Statement analysis, metadata, diagnostics and source locations | core, clickbox |
| `mapper` | TypeScript protocol, virtual modules and separate Bun loader entry points | core, analyzer, clickbox |
| `migrations` | Migration sources, planner, journal and execution | core, clickbox |
| `cli` | Configuration, commands and reports | analyzer, mapper, migrations, clickbox |

Use Effect 4 for tooling and a peer dependency for the optional application integration. Keep core and clickbox free of Effect, including their public declarations. Keep loader code separate from the mapper server so bundling a query pulls in only runtime dependencies. Migration execution must work independently of the analyzer and mapper.

Start with TypeScript. Plain data at package boundaries leaves room to move a measured bottleneck into native code later. No native toolchain is required for the initial design.

## Follow one import

| Stage | Inputs and output | Database access |
| --- | --- | --- |
| Editor or type check | The mapper turns SQL and analysis results into a virtual module with typed parameters, rows and source diagnostics | Configured analysis database for POC 1 |
| Bun preload or bundler | Turn SQL text into a query value with native parameter information and a run method | None |
| Execution | Bind parameters on the supplied client and decode the returned columns | Application target only |
| Explicit description | Resolve a row schema on demand for an Effect consumer | Application target for result metadata |

**Type checking.** Keep the mapper thin. The analyzer owns statement classification, parameter checks and server metadata. Respect quoted text and comments. Refuse conflicting parameter types, duplicate output names and results whose shape cannot be determined reliably. A failed analysis must produce a diagnostic in the SQL file. Never substitute `any` for a successful result.

Use a restricted development connection. Limit analysis to supported metadata operations. Never run writes to determine their shape. Reject unsupported external sources and unsafe expressions before submitting analysis requests. If caching is added, include SQL, schema identity, database, settings, server version and analyzer version. Test saved edits separately from fresh CLI checks.

**Loading.** TypeScript's virtual module disappears at runtime. The Bun preload and optional build plugin translate the import locally. They must work before the mapper has ever run, with an empty cache and no credentials. A combined build that runs type checking still needs the analysis database for that phase. Running Bun directly requires loader registration but no application bundle.

**Execution.** Test a response format carrying column names and types, initially `JSONCompactEachRowWithNamesAndTypes`. Verify the official client exposes both header rows even for empty results. Parse metadata once per response and decode the rows with core codecs. Reject unsupported types, ambiguous columns, incompatible format settings and malformed values. Keep parameter values separate from SQL text. Do not retry uncertain writes.

**Limit of the guarantee.** Without embedded expected metadata, runtime decoding cannot establish that the deployed database still matches the compiler's assumptions. For example, changing a column from UInt32 to UInt64 can change the returned value from number to bigint even when decoding succeeds. Check queries against the intended schema and settings in CI. Test this drift explicitly. Do not promise automatic detection of every mismatch.

## Shared type model and Effect

Preserve database meaning in plain discriminated unions. Keep accepted input, wire representation and decoded value distinct. For UInt64, use an in-range bigint as input, preserve exact decimal text on the JSON path and return a bigint. Test overflow and values above JavaScript's safe integer range. Both the compiler and decoder must apply the same mapping rules.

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

If the chosen response format loses precision, hides metadata or cannot handle zero rows, test another self-describing format before considering generated artifacts. If safe runtime description requires the full development analyzer, narrow the initial description API. Verify these trade-offs with the [packed consumer tests](poc-1.md).
