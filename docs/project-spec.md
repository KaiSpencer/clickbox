# Clickbox

The missing toolbox for ClickHouse development in TypeScript.

**Status** — Initial project specification, 18 December 2026. The examples describe the intended experience. The first experiment is a proposal. No API, package name or compatibility range is final.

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

With a configured Promise client and an `events.name` column of type `String`, the application can use the query directly.

```ts
import getStats from "./db/queries/get-stats.sql"

const rows = await db.query(getStats, { workspaceId: 42n })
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
- **One implementation in TypeScript and Effect.** Share operations, codecs, resource management and errors. Expose Promise and Effect interfaces. Start with the official ClickHouse client for transport. Introduce native code only for a measured need.
- **Make uncertainty visible.** Reject unsupported cases with actionable diagnostics. Provide an explicit raw-client escape hatch. Never silently claim a precise type from stale or incomplete analysis.

## How the pieces fit

### SQL imports

The TypeScript content mapper receives the current file text and produces a virtual module with parameter and result types, source mappings and diagnostics. It runs as a separate process. Command-line checking requires enabling mapper execution, for example `tsc --noEmit --runExternalCode` in a configured TypeScript 7.1 project.

The runtime loader has a separate job. It turns the same import into a value the client can execute. The compiler and loader must agree on the SQL, parameter bindings and result representation. Production execution should require only the application and its target database. It must work without a development database, mapper process or warm analysis cache.

### Types and execution

Represent each supported ClickHouse type once. Derive accepted inputs, returned values, validation, encoding and decoding from that representation. Keep database types, wire values and application values distinct. For example, an HTTP result containing a quoted `UInt64` must reach the caller as the exact `bigint` promised by the mapper.

Keep the query descriptor independent of the execution API. An Effect service owns the operations and scoped resources. A Promise client runs those operations in a shared managed runtime and exposes cancellation, useful errors and deterministic cleanup. Streaming should eventually expose Effect streams and async iterables with the same cleanup guarantees.

### Schema and change analysis

Start by reading an existing schema. Later, support a disposable database built from saved DDL so developers can check proposed changes before applying them. Keep the desired schema, migration history and observed database state distinct.

Use metadata such as `system.columns` and `SHOW CREATE TABLE` to distinguish readable columns, writable columns, defaults and computed values. A schema change should reveal affected queries, insert contracts and dependent views alongside the proposed SQL.

Treat type compatibility and data correctness separately. Changing an incremental materialized view may leave historical rows under the previous transformation. Surface that decision explicitly. Any future backfill or migration execution must be an intentional operation outside editor analysis.

### Feedback and compatibility

- Key analysis by SQL, schema identity, server version, relevant settings and analyzer version. Validate cold and warm behavior against the same fixtures.
- Aim first for reliable refresh after saving. Test edits, additions, deletions and renames separately. The mapper receives one file's contents per transform. Cross-file unsaved edits remain an open editor integration question.
- Keep analysis isolated from production writes and external side effects. Restrict the initial SQL subset and use a disposable server for tests. Never execute arbitrary application statements to discover result types.
- Pin the first test environment. Expand to supported LTS and stable versions as coverage grows. Compare inferred types with actual decoded values, including numeric boundaries and nulls. Record versions and settings when reporting failures.

## Proposed first proof of concept

**Question** — Can one ordinary SQL import produce accurate compiler feedback and real runtime values through both APIs, without a user-run generation step?

Use one pinned ClickHouse instance, one seeded table, one parameterized SELECT, TypeScript 7.1 and Bun. Use a Node process for the mapper if convenient. Start with `String` and `UInt64`. Keep the fixture schema outside the mapper so the server is the authority.

Evidence required before expanding scope:

1. A clean checkout can type-check and run the example without generated declarations. Inspect the imported type and include negative compiler tests so an accidental `any` fails.
2. A missing or mistyped parameter and a nonexistent result property fail type checking. A missing SQL column reports the originating SQL file.
3. Both APIs return identical rows. Round-trip `9007199254740993n` through a parameter and a result column to expose precision loss.
4. Save a changed SELECT alias and verify that an existing TypeScript consumer becomes invalid without restarting the editor. Record editor results separately from fresh CLI checks.
5. Run the application with the analysis cache removed. Verify client cleanup and report cold check time and warm edit latency.

Defer schema file imports, automatic schema provisioning for developers, migration planning, broad type coverage, inline templates, bundlers and unsaved cross-file edits. Keep the first implementation in one package until a real boundary requires a split.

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
