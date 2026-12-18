# Clickbox test strategy

The central contract is that a developer can type check native SQL without a server and then run the same query through a borrowed ClickHouse client. The suites share [migration files](../e2e/migrations), [queries](../e2e/queries) and [consumer types](../e2e/contracts.ts).

## Running the suites

| Command | Scope | Required services |
| --- | --- | --- |
| `nub run test:unit` | Codecs, SQL primitives and migration planning | None |
| `nub run test:integration` | WASM, lexer, chDB, compiler, language server, Oxlint and Rolldown bundle | None external |
| `nub run test` | All three suites | Disposable ClickHouse Server |
| `nub run test:e2e` | Cross-engine parity and public workflows through the official HTTP client | Disposable ClickHouse Server |
| `nub run check` | All four checks below | None external by default |
| `nub run check:types` | Workspace TypeScript types | None |
| `nub run check:sql` | SQL consumer types | Embedded chDB unless `CLICKBOX_URL` is set |
| `nub run check:lint` | Oxlint | None |
| `nub run check:format` | Formatting without writing files | None |

Use `nub run test` to invoke the workspace script. [Vitest](../vitest.config.ts) runs all three projects under Node. The E2E suite runs SQL imports through Nub and plain Node, then runs a standalone Rolldown bundle under Node. To focus on a single integration test, run `nubx vitest run --project integration language-server`. Use `nub run check:sql` to check the example directly with the current environment.

For a full verification run, use `nub run check` and `nub run test`. Compose starts or reuses the local server and waits for readiness. An explicit `CLICKBOX_E2E_URL` skips Compose. Use only a disposable server where the test account can create and drop databases. Test projects clear `CLICKBOX_URL` and supply a unique database explicitly when testing live analysis.

## Writing tests

Use plain Vitest assertions for pure code and `@effect/vitest` for Effect programs. Use `it.effect` for scoped programs with test services and `it.live` for real timers and subprocesses. For suites with dependencies, provide a Layer. Use `excludeTestServices` when the layer needs live services and `buildPerTest` for mutable state. Let the test runner close scopes. Oxlint rejects manual Effect runners in tests.

- **Unit** files live in `packages/*/src/**/*.test.ts`. Keep these independent of engines and network access. Property tests exercise migration journal ordering across generated histories.
- **Integration** files live in `packages/*/test/**/*.integration.test.ts` and `tests/integration/**/*.integration.test.ts`. Use isolated Node forks for native dependencies and keep one active chDB session per process. The compiler checks positive and negative types. The language server test edits a temporary migration, observes a consumer diagnostic and restores the column in one session.
- **E2E** files live in `e2e/**/*.e2e.test.ts`. Share a server and acquire a fresh database per scenario. Release clients and drop each generated database on scope exit. Keep server-specific assertions here.

## Engine boundaries

The [chDB integration test](../packages/core/test/replay.integration.test.ts) provides the same `Database.chdb` layer used for editor analysis. Both engines check MergeTree ordering, seed values and an empty second apply. The [local analysis layer](../packages/migrations/src/local.ts) checks the complete migration snapshot before applying it. Tests cover rejected external sources, literal seed replay, the read-only transition and recovery after fixing malformed SQL or an invalid seed.

The [server suite](../e2e/server.e2e.test.ts) compiles against the embedded mapper, applies migrations through the CLI and runs the Promise and Effect consumers. A parity test compares inferred column names and types with server descriptions and HTTP response metadata, including an alias. A server-only rename breaks live analysis while embedded analysis still succeeds.

Removing a success record tests recovery from uncertain journal history. It does not simulate a dropped HTTP acknowledgement. Passing these cases covers the tested engine versions and settings. Clusters, access-control policies and other versions need dedicated scenarios.

## Profiling integration tests

Run `nub run test:perf` for the integration project or `nub run test:perf language-server` for one file. This enables [Vitest OpenTelemetry](https://vitest.dev/guide/open-telemetry) for that invocation. The command prints the ten slowest tests and a unique local directory under `.profiles/`. The SDK writes locally without a collector or network exporter.

- `summary.json` records the runtime, platform, integration worker count, test arguments, exit code, run duration and individual test durations in milliseconds.
- `trace.json` is a Chrome trace. Open it in Perfetto to inspect Vitest imports, hooks, worker startup and test execution. The mapper records native Effect spans from named `Effect.fn` operations and explicit `Effect.withSpan` calls for WASM and chDB. Filter by the `effect` category to inspect these in their own process lanes. TypeScript internals and module imports before mapper startup are outside these spans.

The summary includes mapper session and replay counts per correlated test. Each operation reports calls, median, p95, maximum and total milliseconds. `firstMs` is the median first invocation per mapper process and `repeatMs` is the median of later calls. These indicate first-use cost within a process, not a cold operating system cache. `selfMs` excludes time covered by direct child spans, counting overlapping intervals once. Other durations are inclusive. For example, migration execution includes its database commands, so adding the rows would count work twice. Mapper requests are correlated locally by worker and start time. The profile leaves ambiguous requests and suite cleanup unassigned. It excludes mapper arguments, SQL and exception details from span data.

For timing comparisons, use the same machine and project filter. Run once to warm filesystem caches, then compare the median of at least three ordinary runs per configuration. For example, alternate `CLICKBOX_TEST_WORKERS=2 nub run test:integration` and `CLICKBOX_TEST_WORKERS=4 nub run test:integration`. Compare wall time rather than adding overlapping test durations. Profile separately to explain differences because tracing has its own cost.

The [editor scenarios](editor.md) share one TypeScript process. Each opens a fresh temporary project and closes its documents before cleanup. The first scenario includes cold mapper startup. Run a single case with `nub run test:perf language-server -t "malformed seed"` to measure it in isolation. Keep profiles private because test names can include SQL fixture text.

## Measuring real mapper startup and reuse

Run `nub run bench:mapper` separately from the test suite. It creates temporary projects with 1, 10, 50 and 100 MergeTree migrations. Each size gets one warm-up and five measured sessions. Rebuild time covers discovery through the first analyzed query, excluding process startup and teardown. Warm timings cover ten further query edits per measured session. The benchmark clears the remote URL and uses the same project code as the editor.

Save the output paths and compare like-for-like runs with `nub run bench:mapper --baseline .profiles/mapper-EXAMPLE/benchmark.json` or `nub run test:perf --baseline .profiles/vitest-EXAMPLE/summary.json`. Positive deltas indicate slower runs. Compare the same machine, filters, worker count and engine versions. These are diagnostic commands with no timing gates.

The editor uses an in-memory journal scoped to a disposable database. The direct chDB migration suite and server E2E suite still exercise the durable journal. Regression tests count real session opens and replays, including failure recovery, independently of machine speed.

## Optional SQL editor tooling

The [SQL protocol test](../tests/integration/sql-lsp.integration.test.ts) launches the CLI over stdio, exercises completion edits and diagnostics, then changes a local migration and verifies the refreshed catalog. A second case holds a local HTTP response open to ensure a warm completion finishes without waiting for remote diagnostics. Both run with the integration suite.

Run `sh editors/vscode/test/smoke.sh` from a graphical session with VS Code on PATH, or set `CODE` to the executable. The script builds the client and uses an isolated VS Code user profile and extensions directory. It disables the trust prompt for this test process, so only run it in a trusted checkout. It checks table hover, column completion and navigation to the migration using VS Code's editor commands.

## Tooling bundles and memory

The workspace prepare script runs [build-tools.mjs](../scripts/build-tools.mjs). The SQL compiler check, integration tests and E2E tests rebuild the same executables shipped in the CLI and mapper package directories. Run `nub run build:tools` when developing the tooling outside those commands. The VS Code client launches the CLI bundle. Applications do not build these tools when importing SQL.

The mapper and CLI use direct Effect imports, with only the Node filesystem and path layers. The build checks esbuild's dependency graph for broad imports and eager HTTP client loading. The driver, SQL server and optional mapper profiler are separate dynamic imports. Keep each package's entire dist directory together. Native chDB and the WASM packages resolve their own assets at runtime.

Run `nub run bench:memory` for the local fixture. For the same schema on a disposable server, set `CLICKBOX_URL` and run `nub run bench:memory --remote`. The remote database must already contain the example events table. The benchmark runs three fresh process pairs under plain Node, removing the workspace preload and compile cache settings. It verifies types, diagnostics, hover and completion before sampling. Ready time covers process startup, protocol initialization and mapper project opening, excluding the first query. Memory excludes VS Code, TypeScript itself and the external database. macOS uses Python 3 to read physical footprint via libproc. On Linux the script reports RSS via ps, which includes shared mappings. Compare results on the same platform.
