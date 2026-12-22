# clickbox-cli

## 0.8.0

### Minor Changes

- 31fa450: `migrate adopt`, `schema accept`, `schema restore` and `schema push` support materialized views with `REFRESH` and without `APPEND`. Adopt such a view together with the table that it replaces. `restore` and `push` drop the view before they change its table, then create it again. When you accept a view that was dropped by hand, `accept` records the identity of its table, so later replacements are reported again.
- cc40567: Accept several changes in one `ALTER TABLE`, such as `ADD COLUMN a String, DROP COLUMN b`. Clickbox sends the statement as written, and approves and records it as a whole. `migrate plan` lists each change under `actions`. Changes that could delete rows depending on their order, or stop halfway, still need a statement of their own.
- 6e18f1f: Accept `IF EXISTS` on `DROP TABLE`, `DROP VIEW` and `DROP COLUMN`. If no earlier migration created the object, `migrate plan` says that there is nothing to drop, and Clickbox records the statement without running it. It refuses the statement if the server has an object of that name that no migration created.

  Accept `SETTINGS alter_sync` and `mutations_sync`, set to 1 or 2, at the end of an `ALTER TABLE`.

- 7be3e8d: Support materialized views with `REFRESH … APPEND TO`, which add rows to a table on a schedule. Migrations can create and drop them, and change their schedule or query in place with `MODIFY REFRESH` and `MODIFY QUERY`. `migrate generate` creates them `EMPTY`, and creating one without `EMPTY` needs approval because ClickHouse runs its query at once. Clickbox refuses `DEPENDS ON` with a view that your migrations do not manage, which ClickHouse accepts and then never refreshes.
- 3278474: `clickbox check --performance` lists filters that cannot use their table's sorting key, for a whole project or in CI. These are the notes that the editor shows. They never change the exit code, and `--json` puts them in a separate `notes` field. Output without the option is unchanged.
- 188e714: Accept `Enum`, `Enum8` and `Enum16` query parameters, such as `{status:Enum('open', 'closed')}`. The parameter's type is a union of the names, and any other value is refused before a request is sent. Values match by name, even when the column numbers its names differently. Upgrade both packages together. A use that depends on the number, such as `<` or `CAST(… AS Int8)`, is reported as an error, and so is a name that is a number, such as `'1'`. Inserts still refuse `Enum`.
- c8ea038: `clickbox explain query.sql --params '{"workspaceId":"42"}'` shows how many parts and granules a query would read from each table on the server in `CLICKBOX_URL`, and which indexes apply. It plans the query without running it, and refuses queries whose subqueries ClickHouse would run to plan them.
- fc1984a: `migrate generate` and `migrate revert` support materialized views with `REFRESH` and without `APPEND`. A new query or schedule changes the view in place. When the table that the view replaces changes, the migration drops the view, changes the table and creates the view again. Creating such a view on an existing table needs `--allow-destructive`.
- e9c8657: Return `JSON` columns with limits or `SKIP`, such as `JSON(max_dynamic_paths = 8, SKIP debug)`, from queries. They have the type `unknown`, like plain `JSON`. A column with typed paths, such as `JSON(user.id UInt64)`, still needs a projection.
- 36c14c3: Accept `JSON` columns with parameters in migrations and adoption, such as `JSON(max_dynamic_paths = 8, user.id UInt64, SKIP debug)`. Changing the parameters of an existing column is refused, because ClickHouse can delete stored values or leave the column unreadable.
- 0b0b50c: Support materialized views with `REFRESH` and without `APPEND` in hand-written migrations. Each refresh replaces the whole `TO` table, so creating such a view needs approval. While it exists, Clickbox refuses changes and inserts to that table, because ClickHouse can undo them without an error. Drop the view, change the table and create the view again in one migration. This needs a database with the `Atomic` engine, so it does not work on ClickHouse Cloud.
- e71c4f7: `migrate plan` prints a token for every plan that has something to apply, not only for sensitive changes. Pass it to `migrate apply --confirm` to run exactly the plan you reviewed: `apply` refuses if the SQL or the target has changed. Plans without sensitive changes still apply without a token. With `--json`, the token is in the new `token` field, and `confirmation` is still present only when the plan needs approval.
- b1265c2: `migrate rebase` works in projects where a migration has waited for a backfill. It refused every rebase from then on. A migration that has its own `requires.json` still has to be moved by hand, and `rebase` links to the steps. If other migrations are still pending, `rebase` names them and links to the steps that keep the order.
- 70a85b6: Refuse to change a self-hosted database that uses the `Replicated` engine and has more than one replica. Clickbox creates plain tables, so their rows and the migration history existed on only one replica, without an error. This also applies if only the journal is in such a database. If Clickbox cannot count the replicas, it refuses too, so the deploying account now needs `SELECT` on `system.database_replicas` for such a database, even with one replica. Read-only commands still work and print a warning, as does a database with one replica. The [migration reference](https://clickbox.dev/docs/migration-reference#replicated-databases) explains how to check for split rows and return to one replica. ClickHouse Cloud is not affected.
- d68a58f: The language server notes filters that cannot use their table's sorting key, for example `WHERE lower(name) = 'x'`. The note comes from your schema alone and never contacts your server. Silence it with `-- clickbox-ignore sorting-key`, or turn notes off with `clickbox.performanceHints`. Hovering a table now shows its sorting key.
- 56d2b05: Queries, commands and bulk inserts from `.sql` imports now send a query ID that starts with `clickbox-` and a hash of the file's text, so you can find a file's queries in `system.query_log`. The ID contains no path or parameter values, needs no extra permission and leaves `log_comment` alone. Upgrade both packages and rebuild your bundle to get it.

### Patch Changes

- 73af9fe: Compare pull request benchmarks with the commit the branch started from. `clickbox bench` used the latest commit on the base branch, so changes made there after branching showed up as regressions or improvements. In a shallow clone it now stops and asks for the full history. `--compare` works as before.
- f962155: `clickbox check --source desired` accepts materialized views with `REFRESH` and without `APPEND`. It failed with "No table … exists at this point", even if `schema/` had that table. `--compare` now also reports how a change reaches such a view, instead of calling the view unsupported.

  Views with `REFRESH` can also come before their tables in `schema/`. This failed with "Could not load saved schema".

- f962155: Show the row type of every query in the editor. The hover on `SELECT` and the inline type hints were missing if the query returned an enum, an IP address, `JSON`, `UInt256` or another type that parameters cannot have.
- 187ef16: `migrate rebase` lists backfills that have started but are not verified, so you can finish them before you apply the migration. When it refuses a migration that writes rows and waits for a backfill, it now names the backfill and links to the steps for moving it by hand.
- e781ed3: Protect managed tables that an unmanaged view with `REFRESH` and without `APPEND` replaces. ClickHouse can undo a change to such a table without an error, so `migrate plan` and `migrate apply` now refuse it and name the view. `schema diff` names the view after a refresh, and `schema accept` asks you to drop it first. `migrate adopt` refuses such a table without its view, and skips the temporary tables of refreshable views instead of stopping on them.
- 9cc56af: Check and adopt materialized views with a named `DEFINER` or `SQL SECURITY NONE`. The offline check failed before, because the embedded ClickHouse has no such user or privilege.
- 657ad44: Link to the Clickbox SQL extension on the VS Code Marketplace from the npm page.

## 0.7.0

### Minor Changes

- a44f774: Generate and accept `ADD COLUMN` with the full declaration: `DEFAULT`, `MATERIALIZED`, `ALIAS` and `EPHEMERAL` expressions, comments, codecs, statistics, settings and a TTL. Generated columns are added in an order that lets one use another. Adding a column with a TTL to a table from an earlier migration needs approval, because ClickHouse replaces expired values. `migrate plan` warns when ClickHouse before 26.8 would ignore the statistics or settings of an added column.
- bc14b21: Change the codec and comment of an existing column, and the comment of an existing table, in hand-written migrations and with `migrate generate`, `schema accept` and `schema restore`. `migrate check` names a codec or setting that ClickHouse refuses. `migrate generate` can also widen a column whose default is an expression.
- d1ec7c0: Add, replace and drop indexes on existing tables, in hand-written migrations and with `migrate generate`. `migrate plan` warns that a new index covers only new and merged rows, and that queries may be slower without a dropped one. A skipped `ADD COLUMN IF NOT EXISTS` for a field of a `Nested` column, or with a quoted function name, no longer shows false drift on columns with aggregate states.
- 873cc44: Change and reset the settings of an existing table, in hand-written migrations and with `migrate generate`. `schema accept` can record changed settings, and `schema restore` can undo them. Changing a setting of a `Memory` table can delete rows, so that needs `--allow-destructive` to generate and approval to apply. `migrate generate` can also rename a column if a TTL uses a field of it.
- 826b107: Set, change and remove the TTL of an existing table or column, in hand-written migrations and with `migrate generate`. Setting a TTL deletes what has already expired, so it needs `--allow-destructive` to generate and approval to apply, unless the same migration created the table.
- 69de0a8: Change the query of a materialized view in place with `ALTER TABLE … MODIFY QUERY`, in hand-written migrations and with `migrate generate --preserve-history`, `schema accept` and `schema restore`. The view is no longer dropped, so no insert is missed. Clickbox refuses a new query that returns a column its `TO` table does not have, which ClickHouse accepts and then ignores.
- 1f7fb71: Accept the table clauses that real MergeTree tables use in `CREATE TABLE`: codecs, comments, TTLs, indexes, projections, constraints, settings, key expressions, computed columns and defaults with expressions, on Summing, Aggregating, Collapsing and VersionedCollapsing tables too. Settings and TTLs that place data on a disk or storage policy are refused by name. `migrate generate` names the clauses it cannot change yet, `migrate plan` warns about settings the server does not know, and redundant parentheses in keys no longer appear as drift on ClickHouse 26.3. Widening a column that another column's expression, a TTL, a constraint, a projection or an index expression uses is now refused, because the expression could then change its result or make inserts fail.
- ad91f2e: Accept the queries that real incremental materialized views use: expressions, functions, `WITH`, subqueries, joins, `ARRAY JOIN` and window functions, and `CREATE MATERIALIZED VIEW IF NOT EXISTS`. Offline checks follow every table and column a view uses, and refuse a rename or drop that would break it. They also refuse a view whose results ClickHouse cannot write to its `TO` table.

### Patch Changes

- f03f5ac: `migrate plan` and `migrate apply` no longer fail when another session is creating or dropping a view at that moment. If the account cannot read the definition of a view or proxy table, Clickbox now names it and asks for the `SHOW` privilege. Before, it could overlook an ordinary view.

## 0.6.0

### Minor Changes

- 54d0028: Plan bounded historical backfills by calendar partition or typed range, estimate source volume and verify each batch. Run independent copies and grouped counts with bounded concurrency, inspect progress and reconcile individual uncertain inserts.
- 9159761: Test ClickHouse pipelines with disposable databases, SQL fixtures, managed migrations and backfills, and result comparisons. Use `clickbox/testing` with promises or `clickbox/testing/effect` with scoped Effect layers.

### Patch Changes

- 58cb948: Continue one schema replay through a whole command instead of starting again for each check, so uncached `migrate plan`, `migrate apply`, `schema push`, `schema accept` and `schema restore` finish sooner. The live target is still read again before and after every apply. Commands also start faster and check the server version without delaying the first request.
- d6a5871: Detect replaced managed tables by UUID on new project journals. Review and accept replacement identities separately from schema changes.
- 55ec3c1: Stop a migration that drops, renames or changes a table when a view reads it through `merge()` with an empty database name, or when a view or `Merge` table matches it with a pattern that JavaScript reads differently from ClickHouse, such as `[[:digit:]]`.
- 6ab67d9: Reuse cached DDL snapshots during migration planning and verification, batch consecutive column additions in chDB, and keep dependency and approval requests bounded as projects grow.
- af0a147: Name the clauses and columns that make a migration unsupported instead of blaming an unrelated DEFAULT or giving a general message. Explain parser limits, unsupported ALTER actions and names that need quoting. Syntax errors give the line and column and no longer quote the SQL, which could contain a password.
- e176133: Restore missing columns in order, reset extra MergeTree settings and replace drifted materialized views whose live queries cannot be replayed locally.
- 64323b7: Stop migration and backfill commands failing with "Cannot verify complete journal visibility" while other projects write to the same journal.
- 92b0f71: Compare live and recorded definitions by structure. Setting order, `AggregateFunction` state versions, inferred view column types and local database names after `JOIN` no longer appear as drift between ClickHouse versions. An explicit `auto_statistics_types = ''` or `default_compression_codec = 'LZ4'` on a live table is now reported instead of ignored.
- 203009c: Record a failed attempt when ClickHouse rejects a CREATE and nothing was created, so the migration can be corrected and applied again. `migrate resolve` clears earlier blocked attempts from the query log.
- e18aebf: Stop a migration that renames, drops or changes a table when an unmanaged materialized view reads that table through a join, subquery, `WITH` or `IN`. Before, only the table that triggers the view was checked. Adding a column is also stopped when an unmanaged view may fail or change once the table has another column, for example with `IN (SELECT * FROM t)`, `UNION ALL SELECT * FROM t` or `tuple(*)`.

## 0.5.0

### Minor Changes

- e4b95c5: Benchmark SQL locally and compare query results, resource usage and ingestion against a Git revision with `clickbox bench`. Define typed workloads with `clickbox/bench` and publish a single updating GitHub pull request report.

## 0.4.1

### Patch Changes

- 23b8007: Resolve completed seed inserts and backfill batches from ClickHouse query logs, report visible running batches, and allow retries after proven pre-execution failures.
- ee7a1c8: Link to clickbox.dev from the npm homepage and documentation links for both packages.
- e106745: Document the supported ClickHouse Server range. Live CLI commands warn and continue when a server is outside the tested range or its version is unknown.
- 538bda4: Preserve materialized view security clauses during adoption and deployment, verify named definers and identify unsupported inner tables by their owning view.
- 47a9b0c: Refuse incomplete journal reads and require database-wide table visibility for adoption without an explicit object list.

## 0.4.0

### Minor Changes

- 79e5eb0: **Action required:** removing a materialized view's definition no longer generates `DROP VIEW` with `--allow-destructive` alone. Name the view with `--drop-view <name>`, as `--drop-table` already works for tables. This also applies to `migrate revert` and the `schema` commands.

  `migrate apply` now waits for a column type rewrite that the server continues after the connection is lost, for example behind a proxy with an idle timeout or after 30 minutes without a response. It records the statement once every stored part holds the new type. `migrate resolve` proves a finished rewrite the same way and no longer needs a query log entry, and `schema accept` can record an integer widening that was made directly on the server.

  Migrations are checked more strictly before they change a table. `plan` and `apply` stop when an ordinary view, or a `Buffer`, `Merge` or `Distributed` table, reads a table that a pending statement renames, drops or alters. A confirmed `apply` checks before each statement that its table is still the one that was approved. Renames and column changes in a database without table UUIDs are refused before the first statement instead of part way through. Column `TTL` clauses are rejected like table `TTL`.

  `check --compare` no longer exits 2 without an explanation. A view that cannot be assessed is reported as a `CB3002` error, and only when the change reaches it. Tables with replicated engines are compared with `history` on their whole definition, not only their columns.

  Other fixes:

  - Tables and databases named `engine` are handled when adopting from ClickHouse Cloud and when generating changes.
  - A mistyped `CLICKBOX_URL` parameter is named in the error instead of being reported as a failed request.
  - Read-only commands such as `migrate status`, `plan` and `schema diff` time out after 30 seconds instead of an hour when the server stops answering.
  - The TypeScript mapper stays running when a schema directory cannot be watched, and reports an invalid `source` option on the option itself.
  - A migrations directory named `schema` is rejected when saved definitions are used, instead of being read as the definitions.

### Patch Changes

- a9ae4d5: `migrate adopt` now adopts `ReplacingMergeTree` tables, with or without a version column, including Cloud's `SharedReplacingMergeTree`. Migrations could already create these tables, but adoption refused them. When a table has non-default `SETTINGS` or a table comment, adoption now names that table in the error instead of the baseline file.
- 3b49ee7: A backfill batch that ClickHouse rejects because the account lacks a grant on the destination no longer blocks the job as an unknown outcome. ClickBox records the batch as failed, names the missing grant, and runs that batch again on the next `backfill run` or `backfill resume`, as `migrate apply` already does for a rejected migration.
- c529094: Internal: split the application impact analysis and the engine error reasons into modules without Node-only imports, so the browser playground runs the same contract comparison, view review and migration planner as `clickbox check` and `clickbox migrate generate`. CLI behaviour is unchanged.
- a53e8d6: `schema accept`, `schema restore` and `schema push` now name the table or view whose live definition or generated change falls outside the supported subset, instead of an internal `migration.sql#00000001` path.
- 01851c6: `migrate apply` now names the missing database when the `journal` setting in `clickbox.config.ts` points to a database that does not exist. Previously it reported a failed ClickHouse request and suggested checking credentials. Create the journal database before the first apply. Clickbox still creates only the default `clickbox` database.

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
