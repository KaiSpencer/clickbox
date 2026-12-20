# clickbox-cli

## 0.3.0

### Minor Changes

- baa5662: **Action required:** `@clickhouse/client` is now a peer dependency of `clickbox` (`^1.26.0`) instead of a bundled exact version. Add it to your application's dependencies if it is not there already, for example `npm install @clickhouse/client@1.26.0`. Clickbox now uses your copy of the client, so error and tuple parameter checks work with any compatible client version.

  Run migrations, drift checks, adoption and backfills against ClickHouse Cloud. Cloud reports `ENGINE = MergeTree` tables as SharedMergeTree. Clickbox reads the default Cloud arguments as the portable `MergeTree` or `ReplacingMergeTree` engine, so applied migrations no longer show as drift and adopted baselines work on Cloud and self-hosted servers. Approval tokens stay valid when `plan` and `apply --confirm` reach different replicas, and journal reads see the latest acknowledged events. Existing confirmation tokens change, so replan before confirming.

  `query.stream()` and `run()` now reject with `DatabaseRejected` and the server's error when ClickHouse 25.11 or later fails part way through a result. Previously the stream could yield rows decoded from the error text and then report a transport failure. Older servers behave as before.

  CLI migrations and backfill batches no longer fail after 30 seconds while ClickHouse is still running the statement. The CLI waits up to an hour without a response and keeps the connection active with progress headers. Override this with `?request_timeout=<ms>` in `CLICKBOX_URL`.

- cce70a6: Check queries and typed inserts against saved schema definitions, refresh editor types on save, and compare application contracts with migration history or live ClickHouse.
- 24d2101: Generate native migrations for literal defaults, same-signed integer widening on non-key MergeTree columns, explicit table renames and approved table drops. Replay partitioned tables and explicit primary keys, report rebuild requirements, and verify sensitive changes against live table identities.

## 0.2.0

### Minor Changes

- a10a8c7: Delegate SELECT semantics to ClickHouse and chDB. Check existing schema snapshots, use native bindings in nested expressions, verify optional result contracts and decode additional RowBinary types. Dynamic projections and reader-only fields use conservative TypeScript types.

  Raw `query()` results now use `Record<string, unknown>` because binary readers can return values outside the input union. SQL imports pin `join_use_nulls` to 0 by default. Set `CLICKBOX_JOIN_USE_NULLS=1` for analysis and loading if the application requires nullable outer joins.

- 483df5f: Support typed SQL imports for funnels, retention, session gaps, usage reports and trace analysis, including selected window functions, parametric aggregates and date gap filling.

### Patch Changes

- 74e1cea: Clear all outstanding backfill pause requests with one resume, even when two pause commands overlap.

## 0.1.0

### Patch Changes

- bd2bc0d: Ship the first coordinated release of the Promise runtime, Effect adapter, SQL mapper and standalone CLI.
