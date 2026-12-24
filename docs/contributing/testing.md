# Clickbox test strategy

The central contract is that a developer can type check native SQL without a server and then run the same query through a borrowed ClickHouse client. The suites share [migration files](../../e2e/migrations), [queries](../../e2e/queries) and [consumer types](../../e2e/contracts.ts).

## Running the suites

| Command | Scope | Required services |
| --- | --- | --- |
| `nub run test:unit` | Codecs, SQL primitives and migration planning | None |
| `nub run test:integration` | WASM, lexer, chDB, compiler, language server, Oxlint and Rolldown bundle | None external |
| `nub run test` | Workspace suites and site tests | Disposable ClickHouse Server and Playwright Chromium |
| `nub run test:site` | Site components, browser engine and CLI parity | None external |
| `nub run test:site:browser` | Desktop and mobile playground scenarios | Built site and Playwright Chromium |
| `nub run test:e2e` | Cross-engine parity and public workflows through the official HTTP client | Disposable ClickHouse Server |
| `nub run test:release` | Upgrade from the latest npm release to the packed CLI | Disposable ClickHouse Server and the npm registry |
| `nub run test:replicas` | A `Replicated` database and the query logs of a cluster, on two servers | Docker with Compose |
| `nub run test:upgrade` | Upgrade minimum to reference under a live project | Docker with Compose |
| `nub run check` | All five checks below | npm or a warm cache |
| `nub run check:types` | Workspace TypeScript types | None |
| `nub run check:sql` | Offline SQL validation and consumer types | Mapper uses embedded chDB unless `CLICKBOX_URL` is set |
| `nub run check:lint` | Oxlint | None |
| `nub run check:packages` | Install the two tarballs and run CLI and loader smoke tests | npm or a warm cache |
| `nub run check:format` | Formatting without writing files | None |

Use `nub run test` to invoke the workspace script. [Vitest](../../vitest.config.ts) runs all three projects under Node. The E2E suite runs SQL imports through Nub and plain Node, then runs a standalone Rolldown bundle under Node. To focus on a single integration test, run `nubx vitest run --project integration language-server`. Use `nub run check:sql` to check the example directly with the current environment.

Install the browser once with `site/node_modules/.bin/playwright install --only-shell chromium`. For a full verification run, use `nub run check` and `nub run test`. Compose starts or reuses the local server and waits for readiness. An explicit `CLICKBOX_E2E_URL` skips Compose. Use only a disposable server where the test account can create and drop databases. Test projects clear `CLICKBOX_URL` and supply a unique database explicitly when testing live analysis. Query parameters on `CLICKBOX_E2E_URL` are kept for each test database.

An external server runs only the tests it can support. Set `CLICKBOX_E2E_FIXTURE_USERS=1` when it defines the `cb_reader` and `cb_deployer` accounts from the [Compose file](../../e2e/compose.yaml). Set `CLICKBOX_E2E_CREATE_USERS=1` when the test account may create users and grant privileges, as the default account on ClickHouse Cloud can. Without these variables, tests that need the accounts are skipped. The Compose server provides both.

Before any test runs, setup compares `clickbox.migrations` and `clickbox.backfills` with the current journal layout. These tables are shared by every run on the server, and an older build may have created them with fewer columns. On the Compose server setup drops an outdated table and prints one line naming it. The first apply recreates it. On an external server setup stops and shows both column lists. Set `CLICKBOX_E2E_RESET_JOURNAL=1` to drop the outdated tables there. Setup also drops test databases and test users older than 24 hours from the Compose server, but never from an external one. Test projects record history in a private journal of their own. Reading a journal compares two snapshots of the whole table and gives up after a second mismatch, so tests that append to one shared journal in parallel can fail each other. Only the few tests about the default `clickbox.migrations` journal pass `sharedJournal` in [server.ts](../../e2e/server.ts). The journal tests create each earlier layout from [layouts.ts](../../e2e/journals/layouts.ts) before Clickbox first uses it.

Every checkout of this repository shares one Compose container on port 18123. To run an isolated server, set a different project name and port in every shell that runs the tests, for example `COMPOSE_PROJECT_NAME=clickbox-e2e-mine CLICKBOX_E2E_PORT=18223`. Remove it afterwards with `docker compose -f e2e/compose.yaml down -v`. Set `CLICKBOX_E2E_IMAGE` to try another ClickHouse image. The Compose file defines the test accounts inline, which needs Compose 2.23.1 or later.

SharedMergeTree only exists on ClickHouse Cloud. Unit and integration tests feed the Cloud metadata that ClickHouse documents through the same normalisation and compare it with chDB replay. To check a release against a real service, create a disposable development service and run the migration and backfill E2E files against it. The tests create and drop `cb_*` databases and write to `clickbox.migrations` and `clickbox.backfills`. They also create Memory tables, whose rows exist on one replica only, so use a service with a single replica. The other E2E files expect the Compose accounts, a local proxy or server-only fixtures. See [ClickHouse Cloud](../migration-reference.md#clickhouse-cloud) for the documented behaviour.

```sh
nub run build:tools
export CLICKBOX_E2E_URL='https://default:PASSWORD@HOST.clickhouse.cloud:8443'
node_modules/.bin/vitest run --project e2e e2e/migrations.e2e.test.ts e2e/backfill.e2e.test.ts
```

E2E files share one ClickHouse server and run in up to four forks by default. Each live test creates its own database. Keep dependent CLI steps in the same test. To diagnose concurrency issues, run `CLICKBOX_TEST_WORKERS=1 nub run test:e2e`. The same variable controls integration workers.

Setup prints the server version it found and fails if it is not the release this run names, so a reused container cannot stand in for another version. The reference job covers the whole suite. The nightly and release jobs for other versions run the same files against `CLICKBOX_E2E_IMAGE`, except `bench.e2e.test.ts`, `compatibility.e2e.test.ts` and the tests of `clickbox dev` in `e2e/dev*.e2e.test.ts`, which always use the pinned reference image. The nightly job for the reference version runs the tests of `clickbox dev` too. `clickbox/testing` also provisions the reference image by default, whatever that variable says, so its pipeline tests take the suite's server from `testServer` and one separate test covers provisioning.

### In-process and subprocess commands

`exec` on a test project runs `migrate`, `schema` and `backfill` commands inside the test worker through [executeCommand](../../packages/cli/src/command.ts), the same code the executable calls. It takes its own arguments, directory and environment, returns the exit code and output, and never touches `process`. This saves a Node startup per command. Use it for what a command does.

Use a real process, through `run` and `cli` in [fixtures.ts](../../e2e/fixtures.ts), for what a process does: signals and crashes, concurrent coordinators, environment and credentials, module loading, proxies that count or break its requests, and packaging. The [parity suite](../../e2e/cli.e2e.test.ts) runs one operator session through both and compares stdout, stderr and exit codes, so add a command there when you add one to the CLI. chDB allows one data directory per process, so `exec` runs one command at a time in each worker.

Four workers are the default because the CI runners have four cores. On one runner, five and six workers finished within the noise of four and made every test slower, two took about 40% longer, and eight was no faster. That is why CI adds runners rather than workers.

A file runs its tests in order, so one long file sets the shortest possible run. Split by behaviour when a file outgrows the rest. Drift is split into accepting, restoring and identity, with its cases in [drift](../../e2e/drift). Backfills are split into process faults and job state, with their project in [backfill-jobs.ts](../../e2e/backfill-jobs.ts). Rebuilds are split into the normal course, faults, identity and restarts after an unknown insert, with their project in [rebuild-project.ts](../../e2e/rebuild-project.ts).

In CI, the slowest file in the slower of the two E2E jobs usually decides how long the run takes. Vitest assigns a file to a job by a hash of its path, so a rename can move it to the other job. The log of each E2E job lists every file with its time.

### The gauntlet

The `e2e/gauntlet*.e2e.test.ts` files take one project with the strangest SQL that Clickbox accepts through one command after another, to find features that break each other. Their schema, queries and seed are in [gauntlet](../../e2e/gauntlet). Expected values come from [a model](../../e2e/gauntlet/model.ts) that computes them without ClickHouse. `gauntlet-gaps.e2e.test.ts` lists what Clickbox still refuses. When you fix a gap, its test fails: delete it and use that SQL in the gauntlet.

## Server compatibility

See the [compatibility guide](../../SERVER-COMPATIBILITY.md) for the release matrix, upgrades and how to reproduce a failure.

## Running the example

Run the examples from this checkout with [Nub](https://nubjs.com/) 0.11.4 and Node.js 24+ with npm.

### Type-check without a server

From the repository root, leave `CLICKBOX_URL` unset and run the following commands. Only enable TypeScript external code in trusted projects. The mapper executes local migrations without a filesystem sandbox.

```sh
nub install --frozen-lockfile
nub run check:sql
```

Try changing `42n` to `42` in [the TypeScript example](../../e2e/promise.ts) and run `nub run check:sql` again. TypeScript expects a `bigint` because [the query](../../e2e/queries/get_events.sql) declares `workspaceId` as `UInt64`. Restore `42n` before continuing.

### Run the query with Docker

Start ClickHouse, apply the example migrations and run [the events query](../../e2e/queries/get_events.sql).

```sh
docker compose -f e2e/compose.yaml up -d --wait
(
  export CLICKBOX_URL=http://default:clickbox@127.0.0.1:18123/clickbox_test
  nub run clickbox migrate plan e2e/migrations
  nub run clickbox migrate apply e2e/migrations
  (cd e2e && nub promise.ts)
)
docker compose -f e2e/compose.yaml stop
```

The [example](../../e2e/promise.ts) checks that workspace `42n` returns one event, `{ id: 2n, name: "failed" }`. It then adds an event to workspace `100n` and checks that the count went up by one. It exits silently on success.

### Counting events

Save [get-stats.sql](../../e2e/queries/get-stats.sql) alongside your other queries.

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

Give each directly projected aggregate an alias, such as `count(*) AS total`. ClickHouse returns a UInt64 count, so both the Promise and Effect APIs return a bigint. [Order by the alias](../../e2e/queries/ranked-events.sql) to show the largest groups first. When no events match, the grouped query returns an empty array and the [standalone count](../../e2e/queries/count-events.sql) returns one row with `total: 0n` under the default settings.

### Adding an event

Say another event comes in for workspace `7n`. Save [insert-event.sql](../../e2e/commands/insert-event.sql) in your `commands` folder.

```sql
INSERT INTO events (id, workspace_id, name)
SELECT {id:UInt64}, {workspaceId:UInt64}, {name:String}
```

```ts
import insertEvent from "./commands/insert-event.sql";

const event = { id: 8n, workspaceId: 7n, name: "sent" };
await insertEvent.execute(client, event);
```

Run `getStats` again. With the sample data, the count for `"sent"` goes from `2n` to `3n`. Try leaving out `name` and TypeScript will flag the call.

Using [Effect](../../e2e/consumer.ts)? Make the same call with `yield* db.execute(insertEvent, event)`. Clickbox checks the table metadata during analysis and only writes when you call `execute`. If the connection drops before you get a response, the row may already be there. Clickbox won’t retry the write automatically.

### Supported cases

- **Queries** use [native ClickHouse analysis](../native-sql.md) for functions, expressions, joins, windows, CTEs and unions. Use aliases for stable member names. Computed projections with value-dependent names or types can produce a dynamic row.
- [**Values**](../types.md) include exact decimals, UTC timestamps, nullable values, arrays, tuples and ordered map entries. Both 64-bit integer types map to `bigint`.
- **Commands** accept one local table, explicit unique columns and a single `SELECT` containing only typed parameters. Use a simple table name. Omitted columns use ClickHouse defaults. Explicit columns must be ordinary or DEFAULT columns with exactly matching supported types. The [command fixture](../../e2e/commands/insert-event.sql) exercises both APIs, including a denied write with the Compose reader. The Promise example round-trips the maximum UInt64 and a string with quotes, control characters, backslashes and Unicode. Runtime execution does no schema lookup, so recheck imports after schema changes. Inline `VALUES`, expressions, `FROM` and bulk formats are outside this subset.
- **Migrations** support simple, unqualified `MergeTree` and `Memory` tables and literal `INSERT VALUES` seeds. Use one writer and a disposable database. An unresolved migration attempt blocks replay.
- **Schema changes** in saved migrations refresh the mapper. In [desired mode](../editor.md#preview-saved-schema-changes), adding, editing or removing a schema definition triggers a refresh. Restart TypeScript after adding migration files or changing a remote schema. Check against the target server in CI because runtime decoding cannot catch every schema difference.

## Reproducing CI

Full PR runs check types, SQL, lint and formatting alongside tests, ClickHouse E2E on the reference release, the server upgrade and package smoke tests. The minimum release runs [nightly](../../SERVER-COMPATIBILITY.md) and [before a release is staged](releasing.md#staging-and-approval). To run it on a branch, use `gh workflow run canary.yml --ref <branch> -f version=<minimum>`. E2E runs as two shards, and `--shard=1/2` reproduces one of them. The upgrade has its own job because it needs its own containers and nothing from the E2E run. See [which checks run](releasing.md#which-checks-run) for release notes and generated version PRs.

The `CI` job passes if every other job passed or was not needed. It is the only check that the `Require CI on main` ruleset requires. `node scripts/merge-ready.mjs <number>` also checks the runs on the minimum and newest release, and whether `main` has changed the same files.

To reproduce a failed step, use Node 24 with `CLICKBOX_URL` and `CLICKBOX_E2E_URL` unset. Run `nub install --frozen-lockfile`, then run the command shown in the failed step. CI uses Ubuntu ARM64 because the Linux x64 chDB binary exceeds Nub 0.11.4’s 512 MiB extraction limit.

## Writing tests

Use plain Vitest assertions for pure code and `@effect/vitest` for Effect programs. Use `it.effect` for scoped programs with test services and `it.live` for real timers and subprocesses. For suites with dependencies, provide a Layer. Use `excludeTestServices` when the layer needs live services and `buildPerTest` for mutable state. Let the test runner close scopes. Oxlint rejects manual Effect runners in tests.

In `*.integration.test.ts`, use Effect for I/O. Use `FileSystem.makeTempDirectoryScoped` for temporary projects, [capture](../../tests/integration/process.ts) for command output and [rpcServer](../../tests/integration/rpc.ts) for JSON-RPC processes. Keep Node-specific adapters in scoped fixtures. Oxlint rejects async functions, direct subprocess and HTTP imports, common filesystem mutations and `onTestFinished` in these suites. Pure assertions can still use plain Vitest.

- **Unit** files live in `packages/*/src/**/*.test.ts`. Keep these independent of engines and network access. Property tests exercise migration journal ordering across generated histories.
- **Integration** files live in `packages/*/test/**/*.integration.test.ts` and `tests/integration/**/*.integration.test.ts`. Use isolated Node forks for native dependencies and keep one active chDB session per process. The compiler checks positive and negative types. The language server test edits a temporary migration, observes a consumer diagnostic and restores the column in one session.
- **E2E** files live in `e2e/**/*.e2e.test.ts`. Share a server and acquire a fresh database per scenario. Release clients and drop each generated database on scope exit. Keep server-specific assertions here.

To inject a network fault, pass the URL from `proxy` in [proxy.ts](../../e2e/proxy.ts) to a client or the CLI. Its rules match the statement text, never timing or request order. It can lose a committed response, fail a request before it reaches ClickHouse, hold a request or response until the test releases it, cut idle connections and reject long URLs. A held request lets a test act at a precise point, such as killing the CLI or pausing a backfill mid-run, without sleeps. It also records each request, so a test can check what reached the server. To act as a restricted user, call `role` in [server.ts](../../e2e/server.ts). The user gets exactly the given grants and is dropped on scope exit.

## Engine boundaries

The [chDB integration test](../../packages/core/test/replay.integration.test.ts) provides the same `Database.chdb` layer used for editor analysis. Both engines check MergeTree ordering, seed values and an empty second apply. The [local analysis layer](../../packages/migrations/src/local.ts) checks the complete migration snapshot before applying it. Tests cover rejected external sources, literal seed replay, the read-only transition and recovery after fixing malformed SQL or an invalid seed.

The [server suite](../../e2e/server.e2e.test.ts) compiles against the embedded mapper, applies migrations through the CLI and runs the Promise and Effect consumers.

One test removes a success record. Another proxies the real INSERT and drops the HTTP response after ClickHouse reports success. Both require the next apply to stop without duplicating data. The [recovery suite](../../e2e/recovery.e2e.test.ts) drives the CLI through the proxy for each recovery path: lost DDL and journal acknowledgements, rejected journal writes, a killed CLI, server rejections, partial permission failures, idle gateways and CRLF checksums. The suite also exercises concurrent calls through one runner, changing UInt32 to UInt64, real query interruption and early stream termination. The Compose fixture includes a SELECT-only account for live analysis. External servers skip that account test.

## Packed consumers

Run `nub run test:packaging` for the isolated installation test alone. Local `nub run test:e2e` includes it. In CI the packages job runs it against the same tarballs as the smoke tests. Use Node 24 with npm and the same ClickHouse setup as the server suite. A cold npm cache needs registry access for third-party packages including the native chDB library. After a successful run on the same platform, use `npm_config_offline=true nub run test:packaging` to reuse the download cache. Every run starts with empty application directories.

The harness installs both release tarballs produced by `nub run pack:packages` with scripts disabled and without dependency overrides. Separate Promise and Effect projects type check and execute SQL through the loader and Rolldown. Each runs again in an isolated production install. The standalone CLI checks local migrations and a live database without requiring a mapper. Set `CLICKBOX_ARTIFACTS` to an absolute directory containing the inventory and tarballs to reuse verified artifacts.

Run `nub run check:packages` for a database-free installation smoke test. It covers setup, the LSP, native replay and missing native dependencies. See [releasing](releasing.md) for the staged publication process.

## Saved state

An upgrade is safe if the new version can continue from what an older one left behind: journal rows in ClickHouse, and migrations and an adopted baseline in the project. The [saved state test](../../e2e/saved-state.e2e.test.ts) loads examples of that from [e2e/upgrade/saved](../../e2e/upgrade/saved), each written by a real build. The current CLI must read the same history, repeat nothing, apply a new migration and finish the paused backfills. It needs no old release and no npm access.

There is one example for each format, not for each release. `01.json` covers 0.1.0 to 0.5.0, and `02.json` covers 0.6.0 onwards. A second test fails if this build writes anything the newest example does not have. If you meant to change the format, check that the older examples still pass, then save a new one:

```sh
nub run build:tools
cd e2e && node upgrade/capture.ts 03.json
```

Never edit or replace an example that a release has written. Users still have that state.

The examples do not cover failed or uncertain attempts, or running an older CLI after an upgrade.

`nub run test:release` does the same with real packages: it installs the latest release from npm, lets it write the state, and continues with the packed CLI. The [release workflow](releasing.md) runs it before staging. Pull requests do not, because the result depends on what npm serves that day.

## Compatibility suite

The [compatibility declaration](../../compatibility.json) pins the embedded and reference engines. [Compose](../../e2e/compose.yaml) pins the multi-architecture image by digest. The [profile](../../e2e/compatibility/profile.ts) checks the running versions and effective settings, including on reused containers and external servers. Use UTC with the analyzer enabled, join and empty-aggregate null settings off, and textual type names in RowBinary. The embedded execution test explicitly quotes 64-bit JSON integers before parsing to preserve precision. Its separate session leaves mapper behavior unchanged.

Run `nub run test:integration` for embedded replay, metadata, actual bound rows and compiler diagnostics. Run `nub run test:e2e` for both analyzers, live compiler diagnostics and the Node runtime. Both are required. The [runtime consumer](../../e2e/compatibility-runtime.ts) checks RowBinary names and types even for empty results and compares Promise and Effect collection and streaming to the same expected values. A server-only rename breaks live analysis. Changing a supported UInt32 column to UInt64 breaks the live TypeScript contract, while the runtime reads a bigint from the new header. It has no embedded schema to detect stale application types.

### Adding a fixture

1. Add native SQL under [queries](../../e2e/queries) and deterministic literal seeds under [migrations](../../e2e/migrations). Order multi-row results explicitly.
2. Handwrite parameter types, ordered column pairs, example inputs, expected rows and any invalid inputs in [cases.ts](../../e2e/compatibility/cases.ts). Use bigint literals for UInt64. Every query file must have one entry. Never regenerate expectations from an engine, mapper or decoder.
3. Add the corresponding real import and independent exact type assertions in [contracts.ts](../../e2e/contracts.ts). Keep invalid SQL in the [rejection project](../../e2e/tsconfig.rejections.json) and check its diagnostic, file and position in [fixtures.ts](../../e2e/fixtures.ts).
4. For unsupported automatic replay, check the offending migration path and rejection reason before any statement executes. The [denied function example](../../e2e/compatibility/live-only) is also rejected by the migrator and runs directly on the server. Keep replication and cluster scenarios separate.
5. Real `CREATE TABLE` statements from other projects are in [statements](../../packages/migrations/test/statements). They are replayed, rendered twice and applied to every tested server. Record the source, commit and licence of anything you add, and leave out projects whose licence does not allow it.

A missing required run, unexpected acceptance or rejection, profile mismatch, type disagreement or value mismatch blocks release. Investigate infrastructure failures and rerun them. Review the pair and rerun both suites when updating the parser, client, RowBinary reader or either engine. Keep failures attributable to a fixture, phase and example index without logging credentials or returned values. Embedded-only tests label the configured pair. Paired tests capture both running versions.


## Profiling integration tests

Run `nub run test:perf` for the integration project or `nub run test:perf language-server` for one file. This enables [Vitest OpenTelemetry](https://vitest.dev/guide/open-telemetry) for that invocation. The command prints the ten slowest tests and a unique local directory under `.profiles/`. The SDK writes locally without a collector or network exporter.

- `summary.json` records the runtime, platform, integration worker count, test arguments, exit code, run duration and individual test durations in milliseconds.
- `trace.json` is a Chrome trace. Open it in Perfetto to inspect Vitest imports, hooks, worker startup and test execution. The mapper records native Effect spans from named `Effect.fn` operations and explicit `Effect.withSpan` calls for WASM and chDB. Filter by the `effect` category to inspect these in their own process lanes. TypeScript internals and module imports before mapper startup are outside these spans.

The summary includes mapper session and replay counts per correlated test. Each operation reports calls, median, p95, maximum and total milliseconds. `firstMs` is the median first invocation per mapper process and `repeatMs` is the median of later calls. These indicate first-use cost within a process, not a cold operating system cache. `selfMs` excludes time covered by direct child spans, counting overlapping intervals once. Other durations are inclusive. For example, migration execution includes its database commands, so adding the rows would count work twice. Mapper requests are correlated locally by worker and start time. The profile leaves ambiguous requests and suite cleanup unassigned. It excludes mapper arguments, SQL and exception details from span data.

For timing comparisons, use the same machine and project filter. Run once to warm filesystem caches, then compare the median of at least three ordinary runs per configuration. For example, alternate `CLICKBOX_TEST_WORKERS=2 nub run test:integration` and `CLICKBOX_TEST_WORKERS=4 nub run test:integration`. Compare wall time rather than adding overlapping test durations. Profile separately to explain differences because tracing has its own cost.

The [editor scenarios](../editor.md) share one TypeScript process. Each opens a fresh temporary project and closes its documents before cleanup. The first scenario includes cold mapper startup. Run a single case with `nub run test:perf language-server -t "malformed seed"` to measure it in isolation. Keep profiles private because test names can include SQL fixture text.

## Profiling E2E tests

Run `nub run test:perf:e2e` for the E2E project without the packaging suite, or name files after it. [process-probe.ts](../../tests/perf/process-probe.ts) is preloaded into every Node process the run starts. Product code is unchanged. The command prints the slowest tests and suites, then one row per CLI command: processes, wall and CPU time, time before the first request, HTTP requests, chDB sessions, history replays, replayed statements and peak RSS. The `forks.js` row holds the commands that ran inside test workers.

Compare counts first. They do not depend on the machine, unlike the timings. Pass `--baseline .profiles/e2e-EXAMPLE/summary.json` to print the difference from an earlier run. For timings, alternate both versions on one idle machine. Two GitHub runners of the same type have differed by more than twice on identical files, so compare CI timings only within one job. The profile is opt-in and has no timing gate.

## Measuring real mapper startup and reuse

Run `nub run bench:mapper` separately from the test suite. It creates temporary projects with 1, 10, 50 and 100 MergeTree migrations. Each size gets one warm-up and five measured sessions. Rebuild time covers discovery through the first analyzed query, excluding process startup and teardown. Warm timings cover ten further query edits per measured session. The benchmark clears the remote URL and uses the same project code as the editor.

Save the output paths and compare like-for-like runs with `nub run bench:mapper --baseline .profiles/mapper-EXAMPLE/benchmark.json` or `nub run test:perf --baseline .profiles/vitest-EXAMPLE/summary.json`. Positive deltas indicate slower runs. Compare the same machine, filters, worker count and engine versions. These are diagnostic commands with no timing gates.

The editor uses an in-memory journal scoped to a disposable database. The direct chDB migration suite and server E2E suite still exercise the durable journal. Regression tests count real session opens and replays, including failure recovery, independently of machine speed.

## Measuring migration commands on large schemas

Run `nub run bench:migrations small`, `medium` or `large`. [schema-gen.ts](../../tests/perf/schema-gen.ts) writes a seeded, byte-identical project for the tier. It contains MergeTree and Memory tables with a mix of column types, a materialized view on about a tenth of the tables, a migration history and a matching `schema/` directory. The history creates and seeds every table, then adds, widens, renames and drops columns. Rows stay tiny: three per table. Two further shapes isolate width and history length. `wide` is one table with 2,000 columns, and `add-columns` is one table followed by 5,000 `ADD COLUMN` statements.

| Tier   | Tables (views) | Columns | Statements | DDL replayed | Backfill batches |
| ------ | -------------- | ------- | ---------- | ------------ | ---------------- |
| small  | 100 (10)       | 5,000   | 300        | 210          | 100              |
| medium | 500 (50)       | 25,000  | 2,000      | 1,550        | 1,000            |
| large  | 2,000 (200)    | 100,000 | 10,000     | 8,200        | 10,000           |

Each command runs in a fresh CLI process with [chdb-probe.ts](../../tests/perf/chdb-probe.ts) preloaded. The probe counts embedded chDB sessions and history replays, which are sessions that execute DDL, and records peak RSS. Live commands send their HTTP traffic through a counting proxy in the benchmark process, which records the number of requests and the longest request line. Neither touches product code. Offline commands run first. Live commands then apply the history to an empty database, plan, read status, diff, run a backfill with one-row batches, and plan and apply one destructive follow-up migration. Finally, the benchmark adopts the same schema from a second database. Every command's JSON output is checked, so a wrong result fails the run.

The live part starts the E2E Compose server like the E2E suite and creates two disposable `cb_` databases. Set `CLICKBOX_E2E_URL` to use another disposable server, or pass `--offline` to skip it. To keep the run off a server that other suites share, give it its own Compose project and port:

```sh
COMPOSE_PROJECT_NAME=clickbox-e2e-bench CLICKBOX_E2E_PORT=18243 nub run bench:migrations medium
COMPOSE_PROJECT_NAME=clickbox-e2e-bench docker compose -f e2e/compose.yaml down -v
```

Small and medium take the median of three samples per read-only command, and large takes one. Change this with `--samples N`. `--limit-minutes N` stops one command after N minutes, 20 by default, and records it as failed. `--only "migrate check,plan (applied target)"` measures a subset. It still runs the empty-target plan and apply that live commands need. The JSON goes to `.profiles/migrations-<tier>-*/benchmark.json`. Compare runs with `--baseline <file>` on the same machine and engine versions. There are no timing gates.

### Results

Measured on 2026-12-21 on an Apple M3 Pro (12 cores, 18 GiB, macOS 26.4.1) with Node 26.15.1. The server was ClickHouse 26.8.68.13 in Docker, and the embedded engine was chDB 3.6.0 (engine 26.11.1.1). Times are wall clock per CLI process. Replays count chDB sessions that executed DDL, each a pass over the history or the desired schema. They were the same in every tier.

| Command                                  | Replays | Small | Medium | Large   | Requests (S / M / L)   |
| ---------------------------------------- | ------- | ----- | ------ | ------- | ---------------------- |
| `migrate check`                          | 3       | 2.2 s | 13.4 s | 71.7 s  | offline                |
| `migrate generate --preview`, cold cache | 3       | 1.9 s | 11.5 s | 61.9 s  | offline                |
| `migrate generate --preview`, warm cache | 1       | 1.1 s | 6.1 s  | 32.0 s  | offline                |
| `migrate generate --preview`, one change | 2       | 1.4 s | 7.3 s  | 36.6 s  | offline                |
| `check --offline`                        | 1       | 1.2 s | 7.3 s  | 38.9 s  | offline                |
| `backfill create`                        | 1       | 0.9 s | 5.3 s  | 28.8 s  | offline                |
| `migrate plan`, empty target             | 1       | 1.1 s | 6.0 s  | 31.8 s  | 26 / 181 / 877         |
| `migrate apply`, empty target            | 2       | 6.5 s | 41.3 s | 221.1 s | 1,249 / 8,384 / 42,080 |
| `migrate plan`, applied target           | 1       | 1.0 s | 5.6 s  | 30.5 s  | 5 / 5 / 5              |
| `migrate status`                         | 0       | 0.2 s | 0.6 s  | 2.0 s   | 3 / 3 / 3              |
| `schema diff`                            | 1       | 0.9 s | 5.2 s  | 28.3 s  | 4 / 4 / 4              |
| `backfill run`                           | 1       | 2.8 s | 19.5 s | 176.3 s | 414 / 4,014 / 40,014   |
| `migrate plan`, one risky change         | 2       | 1.7 s | 10.5 s | 60.4 s  | 9 / 9 / 9              |
| `migrate apply`, one risky change        | 3       | 2.3 s | 15.3 s | 87.1 s  | 16 / 16 / 16           |
| `migrate adopt`                          | 1       | 0.6 s | 2.1 s  | 8.1 s   | 1 / 1 / 1              |
| `migrate adopt --apply`                  | 0       | 0.3 s | 0.6 s  | 2.0 s   | 7 / 7 / 7              |

Peak RSS was 166 to 274 MiB for small, 178 to 420 MiB for medium and 230 to 664 MiB for large, highest for `migrate check`. The longest request line was 287 bytes, except for the risky change. There, the deployment identity query binds every managed name: 2,095 bytes for small, 9,535 for medium and 37,435 for large.

The table predates two changes. A command now continues one replay instead of starting again for each check, and an unchanged history is read from `.clickbox/cache/`. These are small-tier times on the same machine with other work running. The first two columns are means of two alternating runs, and the middle one has replay reuse alone. The last is one later run with the cache too, which earlier commands in that run had filled.

| Command                           | Before             | One replay per command | With a warm cache  |
| --------------------------------- | ------------------ | ---------------------- | ------------------ |
| `migrate apply`, empty target     | 8.8 s, 2 replays   | 7.6 s, 1 replay        | 6.9 s, 0 replays   |
| `migrate plan`, one risky change  | 2.4 s, 2 replays   | 1.6 s, 1 replay        | 0.8 s, 0 replays   |
| `migrate apply`, one risky change | 3.4 s, 3 replays   | 1.7 s, 1 replay        | 1.2 s, 0 replays   |

A command whose history is not cached costs one full replay, even when nothing is pending. Each pass takes about 3 ms per DDL statement on this machine. Applying costs four requests per statement, and a backfill costs four per batch. A plan with pending column changes on an empty target sends one dependency query per affected table.

The `wide` shape finished every command in under one second. The `add-columns` shape was measured with `--samples 1 --only "migrate check,plan (applied target)"`. There, `migrate check` took 13.7 minutes and the empty-target plan took 6.9 minutes. Apply reached the 20-minute limit. It had run its preflight replay (6.9 minutes) and executed all 5,002 statements on the server (6.8 minutes). It stopped at 4,903 of 5,001 DDL statements of its verification replay. Each `ADD COLUMN` costs time in proportion to the table's current width, both in chDB and on the server. One replay of this history is therefore quadratic in its length.

## Optional SQL editor tooling

The [SQL protocol test](../../tests/integration/sql-lsp.integration.test.ts) launches the CLI over stdio, exercises completion edits and diagnostics, then changes a local migration and verifies the refreshed catalog. A second case holds a local HTTP response open to ensure a warm completion finishes without waiting for remote diagnostics. Both run with the integration suite.

Run `sh editors/vscode/test/smoke.sh` from a graphical session with VS Code on PATH, or set `CODE` to the executable. The script builds the client and uses an isolated VS Code user profile and extensions directory. It disables the trust prompt for this test process, so only run it in a trusted checkout. It checks table and result hover, inlay hints, column completion and navigation to the migration using VS Code's editor commands.

That script runs the extension and CLI from the checkout. To test a packaged `.vsix` with a published or packed CLI in a new project, use [release.mts](releasing.md#build-and-test-it-locally), as CI and the release workflow do.

## Tooling bundles and memory

The workspace prepare script runs [build-tools.mjs](../../scripts/build-tools.mjs). The SQL compiler check, integration tests and E2E tests rebuild the same executables shipped in the CLI package. Run `nub run build:tools` when developing the tooling outside those commands. The VS Code client launches the CLI bundle. Applications do not build these tools when importing SQL.

The mapper and CLI use direct Effect imports, with only the Node filesystem and path layers. The build checks esbuild's dependency graph for broad imports and eager HTTP client loading. The driver, SQL server and optional mapper profiler are separate dynamic imports. Keep the CLI dist directory together. Native chDB and the WASM packages resolve their own assets at runtime.

Run `nub run bench:memory` for the local fixture. For the same schema on a disposable server, set `CLICKBOX_URL` and run `nub run bench:memory --remote`. The remote database must already contain the example events table. The benchmark runs three fresh process pairs under plain Node, removing the workspace preload and compile cache settings. It verifies types, diagnostics, hover and completion before sampling. Ready time covers process startup, protocol initialization and mapper project opening, excluding the first query. Memory excludes VS Code, TypeScript itself and the external database. macOS uses Python 3 to read physical footprint via libproc. On Linux the script reports RSS via ps, which includes shared mappings. Compare results on the same platform.

## Playground tests

The [playground](../../site/README.md#migrations) runs the analyzer and planner in the browser on chDB-WASM. Three layers check it.

- **Engine constraints.** [engine.test.mjs](../../site/engine.test.mjs) pins the `chdb-wasm` 0.4.0 limits that the previews work around. An upgrade that changes this behaviour fails the test.
- **CLI parity.** [impact.test.mjs](../../site/impact.test.mjs) applies each playground scenario to a temporary project and compares the browser results with `clickbox check --source desired --compare history --json` and `clickbox migrate generate --preview --json`. It also compares the terminal text with `clickbox migrate generate`, following each flag the CLI asks for and answering its rename question. [inference.test.mjs](../../site/inference.test.mjs) keeps the existing inference checks.
- **Browser scenarios.** `nub run test:site:browser` drives the built playground in Chromium at desktop and mobile sizes.

From the repository root run

```sh
nub install --frozen-lockfile
nub run build:site
nub run test:site
site/node_modules/.bin/playwright install --only-shell chromium
nub run test:site:browser
```

CI runs these tests when a pull request changes a file the site build or its tests read.

## Standalone SQL validation

The [CLI reference](../cli.md#check) and [query checks](../checks.md) document `clickbox check`, its exit codes, JSON report and diagnostic codes. From this checkout run `nub run clickbox check -p e2e --json`. Run `nub run build:tools` first after editing the CLI.

CI runs the offline CLI alongside the TypeScript mapper in `nub run check:sql`. Keep the compiler check for application types. The mapper and editor still select live analysis automatically when `CLICKBOX_URL` is set and no source is configured.

## Native differential tests

The [native corpus](../../e2e/native/corpus.ts) checks individual reads against chDB, TypeScript imports and real servers. The [workload notes](../../e2e/native/SOURCES.md) identify the upstream revisions, adaptations and licenses. ClickBench and OpenTelemetry include upstream SQL. The PostHog, Langfuse and Grafana scenarios are independently written reductions of application patterns. Small synthetic seeds exercise query behavior. In particular, the high-offset ClickBench queries test empty results and column metadata. The dashboard interval example returns DateTime64(9) on embedded ClickHouse 26.11 and DateTime on servers 26.3 and 26.8.

The workload complements the hand-authored consumer examples. Each read gets a named offline and live test. The compiler integration test creates a temporary project and checks both exported types for every import against a small [independent type mapping](../../tests/integration/native-contracts.ts). The live test uses the query factory with compiled bindings and a checked header. It compares Promise and Effect collection and streaming against the official client's JSON response. These tests use UTC and join_use_nulls=1.

Run the normal suite with `nub run test`. For focused work after `nub run build:tools` use the following commands.

```sh
node_modules/.bin/vitest run packages/analyzer/test/snapshot.integration.test.ts tests/integration/compiler.integration.test.ts
node_modules/.bin/vitest run --project e2e e2e/native
CLICKBOX_PROPERTY_SEED=42 CLICKBOX_PROPERTY_RUNS=256 node_modules/.bin/vitest run e2e/native-properties.e2e.test.ts
```

Every full [PR CI run](../../.github/workflows/ci.yml) requires the native suite on the reference release, as part of the E2E suite. The nightly and release workflows run it on the minimum. All use 256 trials per property and their run number as the seed. Reruns preserve that seed. Local runs default to 32 trials with seed 20261219. To replay a failure use its seed and run count. Reduce the shrunk counterexample to a new permanent case and verify it fails before changing the implementation.

1. Add a block to a [workload file](../../e2e/native/workloads) with a unique header such as `-- case session-duration ordered`. Use `unordered` for a multiset and `ties c` to enforce the sequence of the sort column c while permitting equal-key permutations. Prefer a total order. For LIMIT queries keep seeds small enough to avoid ties straddling the cutoff. SQL may span multiple lines and blank lines. For important seed semantics add a [literal example](../../e2e/native/expected.ts) to cross-check the native response.
2. Add independent [column expectations](../../e2e/native/columns.json) and [parameter types and values](../../e2e/native/bindings.ts). A separate native value handles differences in driver input formats. Review any new type against the intended JS representation. Add explicit expected rows for lossy JSON formats such as non-UTF-8 binary. Never regenerate expectations to clear a failure.
3. Keep [schema](../../e2e/native/schema.sql) and [seed](../../e2e/native/seed.sql) statements separated by a semicolon and a blank line. Use synthetic data and record source revisions and adaptations. The nine application examples reuse their original files.
4. Put writes and mutations in isolated databases. The migration probes check replay and adoption separately. Ingestion covers single and bulk writes, omitted defaults and known rejections for INSERT SELECT FROM, JSONEachRow and parameterized VALUES. The last currently reports a syntax error despite working on the server.

## Isolated offline checks

For an isolated offline check from a trusted checkout, build the CLI and mount only the input SQL.

```sh
nub run pack:packages
sh scripts/isolated-check.sh /path/to/schema.sql /path/to/queries
```

The Docker build installs the packed CLI and dependencies before mounting inputs. The check runs as a non-root user with networking disabled, no application credentials, read-only mounts, a temporary filesystem and CPU, memory and process limits. Provide a dedicated query directory containing only SQL and no secrets. This checks SQL only. It does not run the application's TypeScript configuration.
