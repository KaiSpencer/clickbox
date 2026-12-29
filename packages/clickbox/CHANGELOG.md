# clickbox

## 0.14.1

No changes in this release.

## 0.14.0

No changes in this release.

## 0.13.0

No changes in this release.

## 0.12.0

No changes in this release.

## 0.11.0

### Patch Changes

- e1ef46e: Refresh verified ClickHouse builds through 26.12.
- 8a06010: Say what to do in two errors. In a project with a `tsconfig.json` that `clickbox init` has not changed yet, `migrate`, `check` and other commands now name that command. For another config file, such as `tsconfig.app.json`, they show the entry to add. With `enable_analyzer = 0` on ClickHouse 26.9 or later, which no longer accepts it, they say to remove the setting and no longer to allow it for the account. Errors of `clickbox` in your application no longer blame the account for it either.

## 0.10.0

### Patch Changes

- 5dbce5a: Success now means that the rows were written, also for a table with the setting `async_insert = 1`.

  ClickHouse can queue inserts into such a table although Clickbox sends `async_insert = 0`. If your account or client also had `wait_for_async_insert = 0` (the default is 1), an insert was reported as done before ClickHouse had checked its rows. Rows that it refused later were lost without an error. This affected `insert()`, writers and `INSERT` statements in migrations on every supported ClickHouse version, and `INSERT … SELECT` in commands, backfills and rebuilds since ClickHouse 26.10.

  - `clickbox` now waits until such rows are written. If the account may not change this setting, the error names it.
  - `clickbox-cli` now sends its writes with settings that stop ClickHouse from queueing them, and benchmarks wait for their rows. A `SETTINGS` clause in the SQL of a dev fixture still wins. Migrations do not accept one on an `INSERT` of rows. Before, a server that turned the setting on for all tables could also store the migration history under the wrong database, whatever `wait_for_async_insert` was. Later commands then did not find it, and `migrate status` showed applied migrations as pending.
  - `migrate resolve`, `backfill resolve` and `rebuild resolve` no longer take the query log as proof for an insert that was queued without waiting, or if the log does not show whether it was.

## 0.9.0

### Minor Changes

- e046bb6: Add `clickbox dev`, a local ClickHouse for your project. It runs in Docker, creates the tables in `schema/`, loads sample rows from `seed/` and applies schema changes when you save them. A change that would lose or rewrite rows is explained and waits for a reset. `clickbox dev -- npm run dev` also starts your application with `CLICKBOX_URL` set to that database. Set `dev: { version }` in `clickbox.config.ts` to choose the ClickHouse release.

## 0.8.0

### Minor Changes

- 9d54fdc: Bulk inserts accept `{ asyncInsert: true }`, which lets ClickHouse group small requests from many callers into fewer parts. The call still waits until the rows are flushed, and equal rows from separate calls are all kept. The third argument of `insert()` is now an options object with `asyncInsert` and `signal`; passing an `AbortSignal` on its own still works. With Effect, pass the option as the third argument of `db.insert`.
- 6b26cf0: The batching insert writer works with Effect. `db.writer(insertEvents, { onBatchFailed })` returns a scoped writer that sends its remaining rows when the scope closes. `onBatchFailed` returns an Effect that can use services, and `add`, `write`, `flush` and `close` fail with typed errors.
- 188e714: Accept `Enum`, `Enum8` and `Enum16` query parameters, such as `{status:Enum('open', 'closed')}`. The parameter's type is a union of the names, and any other value is refused before a request is sent. Values match by name, even when the column numbers its names differently. Upgrade both packages together. A use that depends on the number, such as `<` or `CAST(… AS Int8)`, is reported as an error, and so is a name that is a number, such as `'1'`. Inserts still refuse `Enum`.
- ce68793: Bulk inserts have a batching writer. `insertEvents.writer(client, { onBatchFailed })` collects rows from many calls and sends them by row count, size or age. `add` waits until rows are buffered, `write` until ClickHouse confirms them, and both wait when the buffer is full. A failed batch is reported with its rows and never sent again. Batches run in the `AsyncLocalStorage` context where the writer was created, never in that of one request.
- e9c8657: Return `JSON` columns with limits or `SKIP`, such as `JSON(max_dynamic_paths = 8, SKIP debug)`, from queries. They have the type `unknown`, like plain `JSON`. A column with typed paths, such as `JSON(user.id UInt64)`, still needs a projection.
- 56d2b05: Queries, commands and bulk inserts from `.sql` imports now send a query ID that starts with `clickbox-` and a hash of the file's text, so you can find a file's queries in `system.query_log`. The ID contains no path or parameter values, needs no extra permission and leaves `log_comment` alone. Upgrade both packages and rebuild your bundle to get it.

## 0.7.0

No changes in this release.

## 0.6.0

### Minor Changes

- 9159761: Test ClickHouse pipelines with disposable databases, SQL fixtures, managed migrations and backfills, and result comparisons. Use `clickbox/testing` with promises or `clickbox/testing/effect` with scoped Effect layers.

## 0.5.0

### Minor Changes

- e4b95c5: Benchmark SQL locally and compare query results, resource usage and ingestion against a Git revision with `clickbox bench`. Define typed workloads with `clickbox/bench` and publish a single updating GitHub pull request report.

## 0.4.1

### Patch Changes

- ee7a1c8: Link to clickbox.dev from the npm homepage and documentation links for both packages.
- 96a6a2c: A failed `expectResult` contract now says which columns differ. The `MalformedResponse` message lists each column with the type ClickHouse returned and the type expected, and names columns that are missing or were not expected. For example: `ClickHouse result schema differs from the expected columns: text is LowCardinality(String), expected String`.
- e106745: Document the supported ClickHouse Server range. Live CLI commands warn and continue when a server is outside the tested range or its version is unknown.

## 0.4.0

### Patch Changes

- c529094: Internal: split the application impact analysis and the engine error reasons into modules without Node-only imports, so the browser playground runs the same contract comparison, view review and migration planner as `clickbox check` and `clickbox migrate generate`. CLI behaviour is unchanged.

## 0.3.0

### Minor Changes

- baa5662: **Action required:** `@clickhouse/client` is now a peer dependency of `clickbox` (`^1.26.0`) instead of a bundled exact version. Add it to your application's dependencies if it is not there already, for example `npm install @clickhouse/client@1.26.0`. Clickbox now uses your copy of the client, so error and tuple parameter checks work with any compatible client version.

  Run migrations, drift checks, adoption and backfills against ClickHouse Cloud. Cloud reports `ENGINE = MergeTree` tables as SharedMergeTree. Clickbox reads the default Cloud arguments as the portable `MergeTree` or `ReplacingMergeTree` engine, so applied migrations no longer show as drift and adopted baselines work on Cloud and self-hosted servers. Approval tokens stay valid when `plan` and `apply --confirm` reach different replicas, and journal reads see the latest acknowledged events. Existing confirmation tokens change, so replan before confirming.

  `query.stream()` and `run()` now reject with `DatabaseRejected` and the server's error when ClickHouse 25.11 or later fails part way through a result. Previously the stream could yield rows decoded from the error text and then report a transport failure. Older servers behave as before.

  CLI migrations and backfill batches no longer fail after 30 seconds while ClickHouse is still running the statement. The CLI waits up to an hour without a response and keeps the connection active with progress headers. Override this with `?request_timeout=<ms>` in `CLICKBOX_URL`.

## 0.2.0

### Minor Changes

- a10a8c7: Delegate SELECT semantics to ClickHouse and chDB. Check existing schema snapshots, use native bindings in nested expressions, verify optional result contracts and decode additional RowBinary types. Dynamic projections and reader-only fields use conservative TypeScript types.

  Raw `query()` results now use `Record<string, unknown>` because binary readers can return values outside the input union. SQL imports pin `join_use_nulls` to 0 by default. Set `CLICKBOX_JOIN_USE_NULLS=1` for analysis and loading if the application requires nullable outer joins.

## 0.1.0

### Patch Changes

- bd2bc0d: Ship the first coordinated release of the Promise runtime, Effect adapter, SQL mapper and standalone CLI.
