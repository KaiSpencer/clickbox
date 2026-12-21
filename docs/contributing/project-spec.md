# Clickbox

The missing toolbox for ClickHouse development in TypeScript.

**Status** — Design review draft, 18 December 2026. The examples describe the intended experience. The first experiment is a proposal. No API, package name or compatibility range is final.

Read the [architecture](architecture.md), [migration design](migration-design.md) and [POC 1 plan](poc-1.md) before implementation. The plan lists the open review decisions.

## What a developer should be able to do

Write ordinary ClickHouse SQL, import it into TypeScript and get accurate types for the values sent and received. Change the schema and see which application code breaks before deploying a migration. Use the same SQL from a Promise application or an Effect application.

Start with an existing ClickHouse project. A developer should be able to adopt one query without transferring ownership of their schema, migrations or deployment process to Clickbox.

## The experience

A developer saves this as `db/queries/get-stats.sql`.

```sql
SELECT name, count() AS total
FROM events
WHERE workspace_id = {workspaceId:UInt64}
GROUP BY name
ORDER BY name
```

With an application-owned official client named `client` and an `events.name` column of type `String`, the application can use the query directly.

```ts
import getStats from "./db/queries/get-stats.sql"

const rows = await getStats.run(client, { workspaceId: 42n })
// Array<{ name: string, total: bigint }>
```

The same import works in an Effect program.

```ts
import { Effect } from "effect"
import { ClickHouse } from "clickbox/effect"
import getStats from "./db/queries/get-stats.sql"

const program = Effect.gen(function* () {
  const db = yield* ClickHouse
  return yield* db.query(getStats, { workspaceId: 42n })
})
```

Renaming `total` in the SQL should break TypeScript consumers of the old property. Misspelling a column should produce a diagnostic pointing back to the SQL. Passing an unsafe integer should never silently change its value.

## Product decisions

- **SQL owns the database definition.** Keep files executable in ClickHouse. Use native parameters. Allow optional application refinements for information SQL cannot express, such as a JSON payload schema.
- **No manual code generation.** After initial compiler and runtime setup, editing SQL should be sufficient. Virtual types and disposable caches are acceptable. Committed generated declarations and a separate generation command should be unnecessary.
- **ClickHouse provides SQL semantics.** Ask a compatible server to resolve expressions, functions and columns. Own the mapping to TypeScript, validation, diagnostics and schema evolution. Learn from Reylo and chkit without depending on either engine.
- **One execution path.** Share TypeScript operations and codecs. The Promise runtime has no Effect dependency. Use Effect 4 for tooling and an optional first-class integration. Start with the official ClickHouse client for transport. Introduce native code only for a measured need.
- **Make uncertainty visible.** Reject unsupported cases with actionable diagnostics. Provide an explicit raw-client escape hatch. Never silently claim a precise type from stale or incomplete analysis.

## How the pieces fit

### SQL imports

The TypeScript content mapper receives the current file text and produces a virtual module with parameter and result types, source mappings and diagnostics. It runs as a separate process. Command-line checking requires enabling mapper execution, for example `tsrs --noEmit --runExternalCode` in a configured TypeScript 7.1 project.

The runtime loader has a separate job. It turns the same import into a value the client can execute. The compiler and loader must agree on the SQL, parameter bindings and result representation. Production execution should require only the application and its target database. It must work without a development database, mapper process or warm analysis cache.

### Types and execution

Represent each supported ClickHouse type once. Derive accepted inputs, returned values, validation, encoding and decoding from that representation. Keep database types, wire values and application values distinct. For example, an HTTP result containing a quoted `UInt64` must reach the caller as the exact `bigint` promised by the mapper.

The application supplies its own client. Loading and bundling SQL require no analysis database or generated metadata. Type checking still uses the development database. At execution, decode values from the target's response metadata. Without the expected schema at runtime, some differences between development and deployment can go undetected.

The optional Effect service adds interruption, typed failures and explicit schema discovery through `db.describe(query)`. The Promise application requires no Effect runtime.

### Schema and change analysis

Start by reading an existing schema. Later, support a disposable database built from saved DDL so developers can check proposed changes before applying them. Keep the desired schema, migration history and observed database state distinct.

Use metadata such as `system.columns` and `SHOW CREATE TABLE` to distinguish readable columns, writable columns, defaults and computed values. A schema change should reveal affected queries, insert contracts and dependent views alongside the proposed SQL.

Treat type compatibility and data correctness separately. Changing an incremental materialized view may leave historical rows under the previous transformation. Surface that decision explicitly. Any future backfill or migration execution must be an intentional operation outside editor analysis.

### Feedback and compatibility

- Key analysis by SQL, schema identity, server version, relevant settings and analyzer version. Validate cold and warm behavior against the same fixtures.
- Aim first for reliable refresh after saving. Test edits, additions, deletions and renames separately. The mapper receives one file's contents per transform. Cross-file unsaved edits remain an open editor integration question.
- Keep analysis isolated from production writes and external side effects. Restrict the initial SQL subset and use a disposable server for tests. Never execute arbitrary application statements to discover result types.
- Pin the first test environment. Expand to supported LTS and stable versions as coverage grows. Compare inferred types with actual decoded values, including numeric boundaries and nulls. Record versions and settings when reporting failures.

## First proof of concept

Can a developer start with an empty ClickHouse database, apply ordinary SQL migrations, import typed queries and inserts, and run the same operations through Promise and Effect? The decisive check is whether compiler types, decoded values and the optional Effect schemas agree, even outside the workspace.

[POC 1](poc-1.md) proposes a Nub workspace, an isolated Docker database and two consumer projects. It covers a forward migration runner and query analysis against the resulting database. Declarative schema planning and automatic provisioning come later.

## What follows if the experiment succeeds

1. **Saved schema changes.** Import a table definition, infer its insert shape and refresh dependent queries in an isolated database. Test a `UInt32` to `UInt64` change from SQL through runtime decoding.
2. **Real project adoption.** Expand codecs, editor diagnostics, version coverage, streaming and deployment integrations against representative repositories.
3. **Schema evolution.** Generate reviewable SQL, detect drift, expose application impact and verify that applying a plan leaves an empty diff.
4. **Pipeline correctness.** Exercise materialized views across insert batches and historical backfills. Compare upgraded and rebuilt results where the developer expects equivalence.

## Design references

- [TypeScript content mapper protocol](https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html) and [directory watching proposal](https://github.com/microsoft/TypeScript/issues/65348)
- [ClickHouse column metadata](https://clickhouse.com/docs/operations/system-tables/columns) and [incremental materialized views](https://clickhouse.com/docs/materialized-view/incremental-materialized-view)
- [Effect runtime and managed resources](https://effect.website/docs/v4/runtime/)
- [Reylo ClickHouse analysis](https://github.com/reylosql/reylo/tree/main/engine/clickhouse) and [chkit schema planning](https://github.com/obsessiondb/chkit/tree/main/packages/core)
