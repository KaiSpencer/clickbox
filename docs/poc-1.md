# POC 1 — From an empty database to typed SQL

[Project spec](project-spec.md) · [Architecture](architecture.md) · [Migration design](migrations.md)

**Partial implementation.** See the [testing guide](testing.md) for verified cases. The milestones below include outstanding work such as broader SQL support, write APIs and migration recovery.

## The demonstration

Start an isolated ClickHouse server, apply SQL migrations and load workspaces and events. Import a parameterized query from Node. Run it through both APIs on a borrowed client and inspect the returned values. Save a changed alias and see an existing TypeScript consumer fail. Fix it, insert more events and verify the new aggregate. Apply the migrations again and show that the seed data did not run twice.

The key technical risk is agreement between virtual compiler types and real runtime values. Prove that early, before expanding SQL coverage.

## Milestones and exit checks

### 1. Workspace and test environment

- Establish the seven [package boundaries](architecture.md) in a Nub workspace. Pin Nub, TypeScript 7.1, Effect 4 and a ClickHouse image. Start with one supported version of each.
- Provide root commands for formatting, linting, type checking, unit tests and Docker E2E. CI runs the same commands as local development.
- Start ClickHouse via root `e2e/compose.yaml`. Wait for a successful query, allocate a unique database per run and clean up on failure. Separate migration privileges from analysis privileges.

### 2. First migration and client

- Build the shared client adapter and the [forward migration runner](migrations.md). Exercise create, status, plan and apply. Seed two related tables with native SQL.
- Prove that a second apply executes nothing. Check divergent history, a stale plan, a known rejection and a lost acknowledgment after a successful INSERT. The last case must block replay.
- Verify in-memory planner decisions separately from actual ClickHouse journal persistence.

### 3. Prove the SQL import early

- Start with one SELECT using `{workspaceId:UInt64}`, a String column and an aliased count. Round-trip `9007199254740993n` as both parameter and returned ID.
- Produce a virtual TypeScript module and a locally loadable query value. Decode actual response metadata, including zero-row results. Run the compiler and runtime independently from cold starts. Do not check in generated declarations.
- Verify exact inferred types. Reject wrong and missing parameters, unknown result properties, stale aliases and misspelled SQL columns. Check that an accidental `any` cannot pass the type assertions.
- Test the actual editor or TypeScript language server after a saved alias edit. Record the observed refresh separately from a fresh CLI check. Measure cold check duration and warm edit latency on the same fixture.
- Before any type check, load and bundle SQL without credentials or an analysis cache. Run the bundle against the target alone. Change a target column type and record which drift the runtime can detect.

### 4. Expand query and write coverage

- Add a join, aggregate expressions, aliases, repeated parameters and nested results. Exercise nullable values and settings that change result types. Unsupported or unsafe statements must yield useful diagnostics.
- Support a parameterized INSERT via `db.execute`. Evaluate a native `INSERT INTO events (...) FORMAT JSONEachRow` header with a separate request body via `db.insert`. Infer the explicit columns from the target. Test defaults, forbidden columns, row validation and parameter escaping. Never execute the INSERT during analysis.
- Test String, Bool, UUID, signed and unsigned integers through 64 bits, floats, Decimal, DateTime and DateTime64. Cover Nullable, LowCardinality, Array, Tuple and Map using representative compositions. Test precision loss, overflow, empty collections and nulls. Document restrictions for each wire format. Reject unrepresentable values rather than coercing them.
- Add `clickbox check` using the same analyzer. Provide minimal setup guidance for the mapper, Node preload and development connection. Keep interactive scaffolding optional.

### 5. Effect integration and packed consumers

- Run the same SQL imports through Promise and Effect. Check equal rows, failure categories, cancellation and continued usability of the borrowed client after scope exit. Use an explicit Effect description to derive row and parameter structs and prove type equivalence with the native exports.
- Pack packages into isolated consumers outside workspace resolution. Test both applications from a fresh install. Inspect Promise dependency trees, public declarations and bundle contents for Effect leakage.
- Run the Promise bundle in a clean environment with only production dependencies, no Effect installation, no mapper and a separately seeded target database. Confirm runtime decoding still agrees with the compiler.

## Root E2E layout

```text
e2e/
  compose.yaml
  fixtures/
    migrations/
    queries/
  projects/
    node-promise/
    node-effect/
  tests/
    migrations/
    inference/
    runtime/
    packaging/
```

Keep shared SQL in one fixture set and copy it into isolated consumers. Use real servers for SQL semantics and controlled faults for ambiguous writes. Capture versions, timings and failing SQL locations in the test report without printing credentials or row payloads.

## Compatibility suite to design

The [current tests](testing.md) compare one parameterized query and an alias. Before expanding the support matrix, design a shared set of native SQL fixtures with independent expected metadata, TypeScript contracts and runtime values. Run the same migrations and queries on chDB and a pinned server. Include empty results, integer boundaries, nullability, nested types, expressions and schema changes as support lands. Keep server-only features such as replication separate.

Decide which chDB and server version pairs we support, how to record settings, which differences should block releases and how unsupported automatic replay should be reported. Record both engine versions with each mismatch. Agreement between engines alone cannot catch a shared decoding mistake.

## Out of scope

Declarative schema imports, automatic diffs, shadow databases, distributed deployment, full offline inference, custom SQL syntax, inline templates, unsaved cross-file edits, editor extensions, persistent caches, broad bundler support, Rust and custom wire protocols all wait. The Rolldown deployment test is the only bundling target.

## Decisions for review

1. **Runtime metadata.** Verify the official client preserves response headers and precision without embedded result types. Test a second format if needed.
2. **Write coverage.** Require parameterized INSERT. Treat bulk JSONEachRow as an experiment with a documented result, so a wire-format limitation cannot force a custom SQL dialect.
3. **Recovery boundary.** Stop on uncertain execution and report evidence. Keep reconciliation tooling outside the POC and restrict migration use to disposable targets until recovery is designed.
