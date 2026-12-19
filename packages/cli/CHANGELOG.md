# clickbox-cli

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
