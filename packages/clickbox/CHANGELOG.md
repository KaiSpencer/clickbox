# clickbox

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
