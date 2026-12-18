# Clickbox architecture

[Project spec](project-spec.md) · [Migration design](migrations.md) · [POC 1](poc-1.md)

**Design review draft.** Use a Bun workspace and TypeScript. Effect 4 powers development tooling and the optional application integration. A deployed Promise application must work with Effect absent from its dependency tree.

## Package boundaries

These are ownership boundaries. Publication and final names can wait until packed consumer tests prove the boundaries work.

| Workspace under `packages/` | Owns | Direct internal dependencies |
| --- | --- | --- |
| `core` | Serializable SQL descriptors, ClickHouse types, parameter and value codecs, structured errors | None |
| `client` | Official client adapter, execution, response decoding, cancellation and cleanup | core |
| `clickbox` | Public Promise API and runtime descriptor entry point | client, core |
| `effect` | Optional `@clickbox/effect` service, Layer, typed errors and schema derivation | client, core |
| `analyzer` | SQL classification, server analysis, metadata, diagnostics and descriptor construction | core, client |
| `mapper` | TypeScript content mapper, virtual modules, source spans and Bun development loader | analyzer, core |
| `migrations` | Source discovery, planning, journal, execution and recovery reporting | core, client |
| `cli` | Config, command routing, orchestration and human-readable reports | analyzer, mapper, migrations, client |

Keep Effect out of the first three packages, including their exported declarations. The integration should share the application's Effect instance through a peer dependency. The CLI and mapper can install Effect as development tooling. Keep compiler APIs, filesystem watchers and CLI dependencies out of runtime imports.

Start with TypeScript. Keep database type descriptions and analysis results portable across processes. Consider a native implementation of a measured bottleneck only after profiling it against the same fixtures.

## One SQL file, two consumers

1. **Analysis.** Classify one native statement. Recognize ClickHouse parameters such as `{workspaceId:UInt64}` while respecting strings, comments and quoted identifiers. Reject conflicting uses of the same name. Use a restricted development connection for supported metadata queries. Never run a write to infer its shape. Reject statements that cannot be analyzed safely, including unapproved external table functions.
2. **Description.** Produce an immutable, versioned descriptor containing the statement kind, SQL, parameter types and ordered result or insert columns. Include source locations for diagnostics in the analysis result. Never embed credentials. Reject ambiguous duplicate result names or value-dependent types that cannot be determined reliably.
3. **Compiler.** The mapper projects the description into a virtual TypeScript module. The default export carries parameter and result types. Type-only exports such as `Row` and `Params` are conveniences. An invalid query produces a source diagnostic. A fallback to `any` is a failed check.
4. **Runtime.** A Bun loader must supply a real descriptor for the same import. TypeScript's virtual module does not create a runtime value. Both consumers use the same analyzer and descriptor version. Verify SQL identity and reject incompatible artifacts.
5. **Execution.** Bind native parameters, encode the request once and validate returned metadata and values against the descriptor. Surface incompatible drift explicitly. Parameter binding must keep data separate from SQL text.

### Proposed development and deployment split

In development, allow the Bun preload to analyze on demand against the configured development database. The compiler and preload run independently. Neither may depend on the other having run first. Check agreement with an empty cache.

For deployment, let the normal Bun application bundle embed descriptors for statically imported SQL through a build plugin. Only the descriptor and runtime code should survive bundling. No separate code generation command, checked-in declarations or analysis connection at application startup. Test this explicitly by removing the development database and tooling before running the bundle against a second database with the same schema. This approach needs a feasibility test in POC 1.

Use the SQL text, database identity, schema fingerprint, relevant settings, ClickHouse version and analyzer version for any reusable analysis cache. Start with conservative invalidation. Refresh saved queries and invalidate affected analyses after migrations. Directory discovery and unsaved cross-file edits require separate evidence before promising live schema editing.

## One type model, two APIs

Keep database meaning distinct from application values. For example, `UInt8` and `UInt32` both decode to numbers but require different range checks. A descriptor records width, signedness, scale, timezone and nested types where applicable. Use plain discriminated unions in core. Effect packages can validate those descriptions with tagged schemas.

| Contract | Example for `UInt64` |
| --- | --- |
| Database type | Unsigned 64-bit integer |
| Application parameter and decoded result | `bigint` in range |
| JSON wire representation | Exact decimal string, with compatible format settings |
| Invalid input | Reject negative values, overflow and lossy numbers before sending |

The shared client owns binding, transport and decoding. It accepts an AbortSignal and reports structured failures. The Effect service acquires and closes a client in scope, forwards fiber interruption, and maps known failures into tagged errors. Preserve defects separately from expected failures. Neither adapter retries uncertain writes.

The optional integration can expose the following interface.

```ts
import getStats from "./get-stats.sql"
import { ClickHouseSchema } from "@clickbox/effect"

const { Row, Params } = ClickHouseSchema.from(getStats)
type Stat = typeof Row.Type
type Input = typeof Params.Type
```

Derive composable Effect structs from field descriptors. The public row schema validates already decoded values. A wire codec, if exposed later, must distinguish encoded and decoded types. Reuse core constraints and test agreement with both native TypeScript exports and runtime rejection cases. Do not decode a value twice.

## Review criteria

The [consumer tests](poc-1.md) own the dependency and parity guarantees. Check actual packed artifacts, emitted declarations and bundle contents. A workspace install can hide an accidental dependency through hoisting.
