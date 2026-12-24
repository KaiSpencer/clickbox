# Profiling and benchmarks

These commands explain where time and memory go. None of them has a limit that fails a build, and CI runs none of them. Run them only when a change is about speed or memory.

## Profiling integration tests

Run `nub run test:perf` for the integration project or `nub run test:perf language-server` for one file. This enables [Vitest OpenTelemetry](https://vitest.dev/guide/open-telemetry) for that invocation. The command prints the ten slowest tests and a unique local directory under `.profiles/`. The SDK writes locally without a collector or network exporter.

- `summary.json` records the runtime, platform, integration worker count, test arguments, exit code, run duration and individual test durations in milliseconds.
- `trace.json` is a Chrome trace. Open it in Perfetto to inspect Vitest imports, hooks, worker startup and test execution. The mapper records native Effect spans from named `Effect.fn` operations and explicit `Effect.withSpan` calls for WASM and chDB. Filter by the `effect` category to inspect these in their own process lanes. TypeScript internals and module imports before mapper startup are outside these spans.

The summary includes mapper session and replay counts per correlated test. Each operation reports calls, median, p95, maximum and total milliseconds. `firstMs` is the median first invocation per mapper process and `repeatMs` is the median of later calls. These indicate first-use cost within a process, not a cold operating system cache. `selfMs` excludes time covered by direct child spans, counting overlapping intervals once. Other durations are inclusive. For example, migration execution includes its database commands, so adding the rows would count work twice. Mapper requests are correlated locally by worker and start time. The profile leaves ambiguous requests and suite cleanup unassigned. It excludes mapper arguments, SQL and exception details from span data.

For timing comparisons, use the same machine and project filter. Run once to warm filesystem caches, then compare the median of at least three ordinary runs per configuration. For example, alternate `CLICKBOX_TEST_WORKERS=2 nub run test:integration` and `CLICKBOX_TEST_WORKERS=4 nub run test:integration`. Compare wall time rather than adding overlapping test durations. Profile separately to explain differences because tracing has its own cost.

The [editor scenarios](../editor.md) share one TypeScript process. Each opens a fresh temporary project and closes its documents before cleanup. The first scenario includes cold mapper startup. Run a single case with `nub run test:perf language-server -t "malformed seed"` to measure it in isolation. Keep profiles private because test names can include SQL fixture text.

## Profiling E2E tests

Run `nub run test:perf:e2e` for the E2E project without the packaging suite, or name files after it. [process-probe.ts](../../tests/perf/process-probe.ts) is preloaded through `NODE_OPTIONS` into the Node processes that the run starts, except where a test replaces that variable. Product code is unchanged. The command prints the 12 slowest test files and the 16 commands that took the most time, with their processes, wall and CPU time, time before the first request, HTTP requests, chDB sessions, history replays, replayed statements and peak RSS. `summary.json` has all of them, and the time of each test. The `forks.js` row holds the commands that ran inside test workers.

Compare counts first. They depend much less on the machine than the timings do. Tests that poll the server still send a varying number of requests. Pass `--baseline .profiles/e2e-EXAMPLE/summary.json` to print the difference from an earlier run. For timings, alternate both versions on one idle machine. Two GitHub runners of the same type have differed by more than twice on identical files, so compare CI timings only within one job. The profile is opt-in and has no timing gate.

## Measuring real mapper startup and reuse

Run `nub run bench:mapper` separately from the test suite. It creates temporary projects with one migration that creates 1, 10, 50 or 100 MergeTree tables. Each size gets one warm-up and five measured sessions. Rebuild time covers discovery through the first analyzed query, excluding process startup and teardown. Warm timings cover ten further query edits per measured session. The benchmark clears the remote URL and uses the same project code as the editor.

Save the output paths and compare like-for-like runs with `nub run bench:mapper --baseline .profiles/mapper-EXAMPLE/benchmark.json` or `nub run test:perf --baseline .profiles/vitest-EXAMPLE/summary.json`. Positive deltas indicate slower runs. Compare the same machine, filters, worker count and engine versions. These are diagnostic commands with no timing gates.

The editor uses an in-memory journal scoped to a disposable database. The direct chDB migration suite and server E2E suite still exercise the durable journal. Regression tests count real session opens and replays, including failure recovery, independently of machine speed.

## Measuring migration commands on large schemas

Run `nub run bench:migrations small`, `medium` or `large`. [schema-gen.ts](../../tests/perf/schema-gen.ts) writes a seeded, byte-identical project for the tier. It contains MergeTree and Memory tables with a mix of column types, a materialized view on about a tenth of the tables, a migration history and a matching `schema/` directory. The history creates every table, seeds the base tables, and in between adds, widens, renames and drops columns. Rows stay tiny: three per base table. The destinations of the views start empty. Two further shapes isolate width and history length. `wide` is one table with 2,000 columns, and `add-columns` is one table followed by 5,000 `ADD COLUMN` statements.

| Tier   | Tables (views) | Columns | Statements | DDL replayed | Backfill batches |
| ------ | -------------- | ------- | ---------- | ------------ | ---------------- |
| small  | 100 (10)       | 5,000   | 300        | 210          | 100              |
| medium | 500 (50)       | 25,000  | 2,000      | 1,550        | 1,000            |
| large  | 2,000 (200)    | 100,000 | 10,000     | 8,200        | 10,000           |

Each command runs in a fresh CLI process with [chdb-probe.ts](../../tests/perf/chdb-probe.ts) preloaded. The probe counts embedded chDB sessions and history replays, which are sessions that execute DDL, and records peak RSS. Live commands send their HTTP traffic through a counting proxy in the benchmark process, which records the number of requests and the longest request line. Neither touches product code. Offline commands run first. Live commands then apply the history to an empty database, plan, read status, diff, run a backfill with batches of one key value each, and plan and apply one destructive follow-up migration. Finally, the benchmark adopts the same schema from a second database. Every command's JSON output is checked, so a wrong result fails the run.

The live part starts the E2E Compose server like the E2E suite and creates two disposable `cb_` databases. Set `CLICKBOX_E2E_URL` to use another disposable server over plain HTTP, because the counting proxy does not support HTTPS, or pass `--offline` to skip it. To keep the run off a server that other suites share, give it its own Compose project and port:

```sh
COMPOSE_PROJECT_NAME=clickbox-e2e-bench CLICKBOX_E2E_PORT=18243 nub run bench:migrations medium
COMPOSE_PROJECT_NAME=clickbox-e2e-bench docker compose -f e2e/compose.yaml down -v
```

Small and medium take the median of three samples per read-only command, and large takes one. Change this with `--samples N`. The plan on the empty target and `migrate adopt` always run once. `--limit-minutes N` stops one command after N minutes, 20 by default, and records it as failed. `--only "migrate check,plan (applied target)"` measures a subset. It still runs the empty-target plan and apply that live commands need. The JSON goes to `.profiles/migrations-<tier>-*/benchmark.json`. Compare runs with `--baseline <file>` on the same machine and engine versions. There are no timing gates.

### What the times depend on

Two results from December 2026 explain the design:

- **Replaying the history takes most of the time.** A pass over the migrations or over `schema/` costs a few milliseconds for each DDL statement, and `migrate check` made three passes. So a command continues one replay instead of starting again for each check, and an unchanged history is read from `.clickbox/cache/`.
- **Many `ADD COLUMN` statements on one table are slow.** Each takes time in proportion to the columns that the table has already, in chDB and on the server. Applying the `add-columns` shape is therefore quadratic in its length. So was its replay, and `migrate check` took 13.7 minutes. Now [replay.ts](../../packages/migrations/src/replay.ts) joins up to 512 plain additions in a row to the same table into one statement in chDB. The server still gets each statement on its own.

Applying costs a fixed number of requests for each statement, and a backfill for each batch. Compare these counts first when you change either.

## Measuring editor memory

Run `nub run bench:memory` for the local fixture. For the same schema on a disposable server, set `CLICKBOX_URL` and run `nub run bench:memory --remote`. The remote database must already contain the example events table. The benchmark runs three fresh process pairs under plain Node, removing the workspace preload and compile cache settings. It verifies types, diagnostics, hover and completion before sampling. Ready time covers process startup, protocol initialization and mapper project opening, excluding the first query. Memory excludes VS Code, TypeScript itself and the external database. macOS uses Python 3 to read physical footprint via libproc. On Linux the script reports RSS via ps, which includes shared mappings. Compare results on the same platform.
