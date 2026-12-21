# Migrations

Manage your ClickHouse schema in native SQL. Migrations are ordered, forward-only SQL files. Clickbox validates them offline, shows you the exact statements before they run and records each one in a journal on the target database.

You can write migrations by hand, or keep your desired tables under `schema/` and let Clickbox [generate the migration](#generate-a-migration) for you. Already have a database? [Adopt it](#adopt-an-existing-database) without running any DDL.

> [!WARNING]
> Clickbox is pre-1.0 and the migration runner is deliberately conservative.
>
> - Run one `clickbox` process per target. There is no distributed lock, so serialize deployments yourself.
> - A migration with several statements is not atomic. A failure can leave it partly applied, and Clickbox then stops until you [resolve it](#recover-from-a-failed-migration).
> - Only the [supported SQL](#supported-sql) is accepted. Everything else is rejected before any statement runs.
>
> Try it against a disposable or staging database before you point it at production.

## Create your first migration

In a new project, scaffold a migration.

```sh
npm install -D clickbox-cli
npx clickbox migrate create initial
```

This writes `migrations/<timestamp>_initial/migration.sql` and a project ID in `migrations/.clickbox.json`. Commit both. To create only the project ID, run `npx clickbox migrate init`.

Paste this into the generated `migration.sql`.

```sql
CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id;
ALTER TABLE events ADD COLUMN country String;

CREATE TABLE totals (country String, n UInt64) ENGINE = Memory;
CREATE MATERIALIZED VIEW country_counts TO totals AS
SELECT country, count() AS n FROM events GROUP BY country;
```

Validate it offline. This replays the SQL in embedded chDB and needs no credentials.

```sh
npx clickbox migrate check
```

```text
Replayed 4 statements in chDB
```

Then set `CLICKBOX_URL` to the target database and review the plan. `plan` is read-only.

```sh
export CLICKBOX_URL='http://user:password@localhost:8123/my_database'
npx clickbox migrate plan
```

```text
0 applied · 4 pending

20261220180915_initial/migration.sql#00000001
CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id;

…

20261220180915_initial/migration.sql#00000004
CREATE MATERIALIZED VIEW country_counts TO totals AS
SELECT country, count() AS n FROM events GROUP BY country;
! events → country_counts → totals
  Existing rows are not processed by this view. Review historical coverage before backfilling.
```

The plan calls out that a new materialized view only sees rows inserted after it exists. See [backfills](backfills.md) for the historical rows. Apply the plan and check the result.

```sh
npx clickbox migrate apply
npx clickbox migrate status
```

```text
4 applied · 0 pending
```

A second `apply` reports `Up to date`. Add `--json` to any command for automation. Plan output includes your SQL, so treat it as sensitive.

## Project layout

```text Layout
migrations/
  .clickbox.json                  project ID, commit it
  20261218090000_initial/
    migration.sql
  20261218100000_add_country/
    migration.sql
schema/                           optional desired definitions, one CREATE per file
external/                         optional read-only contracts for tables you do not manage
backfills/                        optional backfill jobs
```

`schema/`, `external/` and `backfills/` sit beside the migrations directory. Pass a directory after the command to use a different one, or set it in [configuration](configuration.md#project-configuration).

The journal lives in `clickbox.migrations` on the target, scoped to your project ID and the current database. The first `apply` needs permission to create that database and table. The journal is append-only and a started migration is immutable. Fix an applied migration with a new one.

> [!NOTE]
> The project ID ties a checkout to its journal. If you lose `.clickbox.json`, restore it from version control. A freshly generated ID starts an unrelated history.

A project with no `.clickbox.json` uses the original layout of numbered single-statement files and a `_clickbox_migrations` journal table in the target database.

## Adopt an existing database

Set `CLICKBOX_URL` to the existing database and name the objects you own. Leave out every `--table` flag to export all visible application tables and views in the selected database.

```sh
npx clickbox migrate adopt --table events --table totals --table country_counts
```

Clickbox reads metadata, orders tables before views and replays the exported DDL in disposable chDB. It writes one SQL file per object under `schema/`, a timestamped baseline migration and the project ID. It copies no rows and writes nothing to the target. It refuses to overwrite an existing schema directory or migration history.

Review the object list, because the server can hide objects from your account, and check the generated definitions for sensitive literals and environment-specific details before you commit them.

Use the same committed baseline and project ID in every environment, and pause schema changes while you verify a target.

| Target | Command | Result |
| --- | --- | --- |
| Existing database that matches the baseline | `npx clickbox migrate adopt --apply` | Verifies the recorded objects and records the baseline without running its DDL |
| Empty database | `npx clickbox migrate apply` | Creates the tables and views, then runs later migrations |
| Missing or mismatched objects | `npx clickbox migrate adopt --apply` | Stops before recording anything. Reconcile the differences, then try again. |

After recording, use `migrate status` and `migrate apply` as usual. Objects outside the baseline stay unmanaged. If a baseline object already exists on a target that has not recorded the baseline, `plan` and `apply` stop before creating the others.

The runner applies the committed migration SQL, not the files in `schema/`. After editing an exported definition, [generate a migration](#generate-a-migration) before you deploy.

- Full adoption checks database-wide `SHOW TABLES` with `CHECK GRANT`. With narrower permissions, name each intended object using `--table`. Missing or invisible names stop capture.
- Adoption covers one database and the [supported SQL](#supported-sql). Select specific objects to leave out unsupported engines and ordinary views.
- For a materialized view, include its destination, and either select its source or [pull it as an external contract](#tables-you-do-not-manage) first.
- Database qualifiers are removed, so the target database can have a different name in each environment.
- Verification compares server-rendered definitions conservatively. A formatting or version difference can need review even when the schemas are equivalent.

## Generate a migration

Keep one `CREATE` statement per file under `schema/`, holding the full desired set of managed objects. Start with the files adoption wrote or write them yourself. Leave the directory out entirely for a project that only uses hand-written migrations.

Edit a definition, then generate the change.

```sh
npx clickbox migrate generate add_region --preview
npx clickbox migrate generate add_region
```

```text
ALTER TABLE events ADD COLUMN region String;
Created migrations/20261220180928_add_region/migration.sql
```

Clickbox replays your migration history in chDB, compares it with the desired definitions and writes the difference. Before writing, it replays the candidate migration and requires a second comparison to come back empty. Commit the schema edit and the migration together.

```sh
npx clickbox migrate check
npx clickbox check
npx clickbox migrate plan
npx clickbox migrate apply
```

`migrate check` fails when `schema/` and the migrations disagree, so run it in CI to catch a schema edit that is missing its migration. `clickbox check` [validates your application queries](checks.md) against the result. Clickbox reuses DDL snapshots in `.clickbox/cache/` when the ordered SQL, external contracts and chDB version match. Live commands still inspect the target. `migrate check` still executes seed inserts locally. The cache is disposable. Add `.clickbox/` to `.gitignore`.

During embedded replay, Clickbox can combine consecutive plain `ADD COLUMN` statements on the same table. Live deployment executes and journals each original statement separately. A long sequence of alterations on one wide table can still be expensive on the server.

### Changes that need a decision

Generation never guesses when a change could lose data or has more than one meaning.

| Desired change | What to do |
| --- | --- |
| Add a column with a literal default | Review the value historical rows will read. |
| Set, change or remove a default | Plan and confirm. Parts without a stored value can read differently, and old values are not materialized. |
| Rename a column | Choose interactively or pass `--rename events.label=title`. The types must match. |
| Drop and re-add instead of rename | Pass `--no-rename`, review the data loss, then add `--allow-destructive`. |
| Widen an integer | Preview, then generate with `--allow-rewrite`. Plan and confirm the deployment. |
| Rename a table | Pass `--rename-table events=archive`. Keep the definition identical and make other edits separately. Update callers of the old name. |
| Drop a table | Pass `--drop-table archive --allow-destructive`. Verify backups first. A later revert cannot restore rows. |
| Replace an incremental view | Pass `--allow-destructive`, and `--preserve-history` to keep prior results. Rows already in the destination keep the old transformation. Pause writes across the replacement. |
| Remove an incremental view | Pass `--drop-view country_counts --allow-destructive`. New source rows stop reaching its destination. Rows already there stay. |

Repeat the table and view flags for independent changes. Removing or renaming a file never drops anything by itself: name the table with `--drop-table` or the view with `--drop-view`. At least one desired object must remain. With `--json`, inspect `changes` for compatibility, stored data impact and approval requirements.

### Confirm destructive changes

Changes that can lose data or rewrite stored values need approval twice: a flag when you generate, and a token when you deploy.

```sh
npx clickbox migrate plan
```

```text
5 applied · 1 pending

20261220180930_drop_region/migration.sql
ALTER TABLE events DROP COLUMN region;
! Stored values will be lost.

Sensitive changes. After review, pass --confirm 1b7a2ecac03124b73857
```

```sh
npx clickbox migrate apply --confirm 1b7a2ecac03124b73857
```

The token is bound to the reviewed SQL and the target. Plan again if either changes. Tokens detect a stale plan. They are not a lock, so still serialize writers yourself.

During a confirmed `apply`, each statement first checks that its table is still the one you approved. If a table was replaced after the plan, that statement does not run and `apply` stops. Earlier statements stay applied, so review the target and plan again.

### When a table needs rebuilding

Changes to an existing sorting key, primary key, partition key, engine or key column require a rebuild. Clickbox reports the requirement and no flag enables automatic reconstruction. It never starts a copy or swaps tables for you.

1. Create a side-by-side replacement table. Plan explicit column mappings and conversions.
2. Pause ingestion or establish a separately verified delta strategy. Copy bounded batches with a [backfill](backfills.md) where it fits.
3. Verify coverage, counts and value invariants. Review dependent views, queries and writers before cutover.
4. Cut over as a separate, coordinated step. Keep the original table for recovery.
5. Clean up only after validation, with a separately approved destructive migration.

## Supported SQL

Hand-written and generated migrations follow the same admission rules. Both the offline check and deployment validate the whole migration before running anything. A refusal names the clauses that are not supported and the columns that use them, for example `Not supported: CODEC (payload), table TTL`.

- **Tables.** Unqualified `Memory`, `MergeTree` and `ReplacingMergeTree` tables. New definitions can use simple identifier or tuple keys and partitioning by `toYYYYMM(date_column)`.
- **Columns.** Additions, drops and renames. Defaults must be literals: quoted strings for `String`, and in-range decimal integers for the signed and unsigned 8, 16, 32 and 64-bit types. Function defaults and computed columns are not supported.
- **Integer widening.** Same signedness only, on ordinary non-key MergeTree columns. Keep the default unchanged while widening and change it separately. Use a replacement column and a verified backfill for other conversions.
- **Views.** Incremental materialized views with a single source and an explicit `TO` destination. Adoption keeps `DEFINER` and `SQL SECURITY` exactly as rendered. Review the saved identity and its privileges on each target. Deployment checks named accounts in `system.users` before sending DDL. A hand-written `CURRENT_USER` binds to the deploying account.
- **Data.** `INSERT … VALUES` with literal rows, for seed data.
- **Replication.** Offline replay adapts supported `ReplicatedMergeTree` and `ReplicatedReplacingMergeTree` definitions for chDB, which tests the logical SQL only. Deployment rejects replicated engines and distributed DDL. [ClickHouse Cloud](#clickhouse-cloud) is supported because it manages replication for you.

Table renames and column modifications need tables with non-zero UUIDs, which rules out databases that use the `Ordinary` engine. `plan` and `apply` check this before the first statement runs.

Before a statement renames or drops a table, or changes, renames or drops one of its columns, the runner looks for objects that depend on the table and that Clickbox does not manage:

- materialized views that read from it or write into it, including through a join, subquery, `WITH` or `IN`
- ordinary views, and `Buffer`, `Merge` and `Distributed` tables, that read it from any database your account can see, including through `merge()`, `cluster()` or `remote()`

Adding a column can also break a view, or change what it returns. Clickbox stops if an unmanaged view reads the table and any of these is true:

- It uses the table after `IN`, or reads it with `SELECT *` after `IN`, as a single value, on one side of a `UNION`, `INTERSECT` or `EXCEPT`, or in a subquery with a list of column aliases.
- It uses `*` in an expression, such as `tuple(*)`, `* APPLY(f)` or `ORDER BY *`, or in the select list of a query with a join, `GROUP BY` or `DISTINCT`. `count(*)` is not affected.
- It uses `SELECT *` with a position, such as `ORDER BY 2`.
- It already uses the new column's name for something else, or selects a column with that name from a joined table without an alias.

Some of these views would keep working, because that can depend on the column's type and on the other tables.

It stops at the first one it finds and names it. Remove that object, apply the migration, then recreate it. Grant metadata visibility for dependent objects, and review dependencies your account cannot see.

## Detect and repair drift

`schema diff` compares the migrations applied on a target with its live metadata and exits non-zero on drift.

```sh
npx clickbox schema diff
```

```text
No managed drift
```

Definitions are compared by meaning, not by text. The order of table settings, the database name in front of a local table and the state versions that newer servers write inside `AggregateFunction` types are not drift. If a migration names a state version, it must match. A setting that exists on only one side is drift, even when its value equals the server default.

If a view migration declares no column list, its live column types may differ from local replay as long as the server infers them from the same query. A declared list must match.

A `replaced` difference shows the recorded and live UUIDs of a managed table, even when the definitions match. Check the replacement's data before confirming `schema accept`. This records the new identity on this target only. It creates no migration and restores no data. Run `schema diff` again to review any remaining definition changes.

Finish or set aside pending work first. Each command below previews the SQL. Review it, then repeat with `--confirm <token>` and, where required, `--allow-destructive`.

| Command | Effect |
| --- | --- |
| `npx clickbox schema accept` | Captures supported live changes as a forward migration and records it on this target. Update `schema/` to match. |
| `npx clickbox schema restore` | Applies corrective SQL to return managed objects to the recorded state. |
| `npx clickbox schema push` | Applies desired SQL directly to a disposable target. This bypasses history and can leave drift. |

Restore puts missing columns back in their recorded positions. Existing rows read the column defaults. Dropped values cannot be recovered. Restore can also reset extra MergeTree settings to server defaults. Review those defaults before confirming. Clickbox still refuses to accept unsupported settings into history.

To replace a drifted materialized view whose live query cannot be replayed locally, pause ingestion and preview `schema restore --preserve-history --allow-destructive`. The recorded query is verified before replacement. Existing destination rows are preserved.

If a table was renamed outside Clickbox, restore the original name before generating the rename. Accepting a schema cannot prove the previous identity.

`schema accept` can record an integer widening that was made directly on the server, once every stored part holds the new type. While that rewrite is still running, or after it failed, `accept` stops and asks you to wait and inspect `system.mutations`. `restore` and `push` never change a column's type. Use a migration for that.

### Tables you do not manage

Capture a table another team or tool owns as a read-only contract so your queries and views can reference it offline.

```sh
npx clickbox schema pull --external --table upstream
```

The definition is written to `external/`. Review the preview before confirming a changed contract. Clickbox never generates deployment DDL for external objects, and unrelated objects stay outside every comparison.

## Recover from a failed migration

Clickbox never retries a statement whose outcome is unknown. Use `npx clickbox migrate status --json` to inspect a blocked attempt.

| Situation | What happens | What to do |
| --- | --- | --- |
| The server rejects a statement for missing permissions | The attempt is recorded as failed | Grant the permission and run `migrate apply` again with the same files. Earlier acknowledged statements are skipped. |
| A migration is rejected before any statement succeeds | Nothing is pinned yet | Edit the migration and apply again. The first successful statement pins the whole migration's checksum. |
| A DDL statement's response is lost | The attempt is uncertain and blocks further runs | Run `npx clickbox migrate resolve <attempt-id>` with the ID exactly as the error prints it. It records the statement only when the live schema proves the expected transition. |
| The connection drops during a column type rewrite | `apply` [waits for the server to finish](#long-running-statements), then continues | Nothing, unless the rewrite fails or you stop the CLI. Then use `migrate resolve` as above. |
| An `INSERT`'s response is lost | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>` after the query log flushes. A single matching `QueryFinish` on the executing replica proves the seed completed. Missing, inaccessible or conflicting records leave it blocked. |
| The server rejects a `CREATE` that passed the offline check, for example on an older version | The attempt is recorded as failed when the server returned an exception, the object is absent and the query has ended | Correct the migration or the target and run `migrate apply` again. If an earlier statement in the same migration already ran, its files are pinned, so correct the target instead. |
| A rejected `CREATE` left an uncertain attempt | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>` with the original files after the query log flushes. It records the rejection when `system.query_log` holds the exception and the object is absent. |
| Other server errors and interrupted writes | The attempt stays blocked | Inspect the target before continuing. |

A DROP refused by the table size guard is recorded as failed. Review the guard and plan again. If the journal loses the acknowledgement for a start record, the same process can mark that attempt failed after reading it back, before dispatching SQL. An interrupted process cannot make that guarantee. An empty query log never authorizes a retry.

Proving that a rejected `CREATE` left nothing behind needs `SHOW TABLES` on the target and read access to `system.processes`. `migrate resolve` also reads `system.query_log`. If an object with that name exists, including one that `IF NOT EXISTS` would have kept, the attempt stays blocked until you rename or remove it. ClickHouse Cloud and `Replicated` databases apply DDL across replicas, so one replica cannot prove absence and the attempt stays blocked there.

Two more commands produce forward corrections.

- `npx clickbox migrate revert <migration-directory-name>` generates a new migration that undoes a supported change. Update `schema/` to match. Reverting a schema cannot recover deleted rows.
- `npx clickbox migrate rebase <migration-directory-name>` reorders an unpublished migration from your branch against a trusted target. Preview it, confirm the migration is unpublished everywhere, then repeat with the confirmation token.

## ClickHouse Cloud

Migrations, drift checks, adoption and backfills work against ClickHouse Cloud. Write `ENGINE = MergeTree` as usual.

Cloud stores such tables as SharedMergeTree and reports them as `SharedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')`. Clickbox reads exactly these server-chosen arguments as the logical engine, for example `MergeTree` or `ReplacingMergeTree(ver)`. Adopted schema files and baselines keep the portable form, so one committed baseline works on Cloud and on a self-hosted server. Any other Keeper path or replica name still appears as drift or as an unsupported engine, and migrations that name Shared or Replicated engines directly are rejected.

A Cloud service can route each request to a different replica.

- Confirmation tokens bind to the journal table's UUID, which every replica shares, and the current database. Migration and schema approvals also include the UUIDs of the managed objects, so replacing a table invalidates an earlier approval even when its definition is unchanged.
- Before the first `apply` creates the journal, tokens fall back to the server UUID. If a confirmation is reported as stale, plan again.
- Journal reads, backfill pause checks and the check that a backfill starts with an empty destination use `select_sequential_consistency = 1`, so an acknowledged write is visible from any replica.
- The single-writer rule still applies. Run one CLI process per target.

## Long-running statements

Because Clickbox never retries a statement whose response was lost, commands that change the target wait for slow work instead of timing out. Commands that only read fail fast when the server stops answering.

| Statement | Time allowed without a response |
| --- | --- |
| Synchronous column modification, such as a type rewrite | 30 minutes, then the CLI [watches the server](#column-type-rewrites) |
| Other statements from `migrate apply`, a confirmed `schema restore` or `push`, and backfill batches | 1 hour |
| Commands that only inspect the target or record a decision, such as `migrate status`, `plan`, `resolve`, `schema diff` and every preview | 30 seconds |
| Live query analysis | 30 seconds, with its own server-side limits |

The CLI asks ClickHouse for a progress header every 10 seconds. Statements that move rows through a query, such as a backfill batch, send them, which keeps the socket and most load balancers active. The CLI accepts up to 1 MiB of these headers, which is several hours of progress.

Override the defaults with query parameters in `CLICKBOX_URL`, for example `?request_timeout=600000`, or `?clickhouse_setting_http_headers_progress_interval_ms=5000` behind a proxy with a shorter idle timeout. The client logs a warning for each overridden value. These parameters apply to every connection made from that URL, including live query analysis, and one `request_timeout` replaces both migration limits.

If the connection still drops, the attempt has an unknown outcome and blocks further runs. Check `system.query_log` for the attempt's query ID before continuing.

### Column type rewrites

A type rewrite, such as widening an integer, runs synchronously and sends nothing until it finishes. A large table can take longer than the 30 minutes above, or longer than the idle timeout of a proxy or load balancer in front of ClickHouse.

ClickHouse keeps rewriting after the client has gone, so `apply` does not give up when that connection is lost. It prints a notice and checks the server every few seconds.

```text
Connection lost during the rewrite of events.n. Waiting for the server to finish it.
```

When every stored part holds the new type and the table has no unfinished mutation, `apply` records the statement and continues with the rest of the migration. You can leave it running.

The attempt is left with an unknown outcome, as for any other statement, if the rewrite fails, if the statement never reached the server, or if the CLI can no longer reach it. The same applies when you stop the CLI while it waits. The rewrite carries on without it. Once it has finished, run `migrate resolve` with the attempt ID. It records a rewrite on the same evidence: the new type in every stored part, and no outstanding or failed mutations on the table.

## What the journal records

Each event stores the project, database, migration path, checksum, attempt ID and phase. Journals created by current versions also record server timestamps, a checksum version, the attempt ID as the statement's query ID and the elapsed milliseconds for completed attempts. Journals created by earlier versions keep their original columns and continue to work.

New project journals record nonzero table UUIDs at creation or adoption. Renames carry the identity forward and drops retire it. Legacy projects, tables without UUIDs and historical events without recorded identities use definition comparisons only. To enable tracking for future creates and adoptions on an older project journal, run `ALTER TABLE clickbox.migrations ADD COLUMN IF NOT EXISTS table_ids String` with your journal's name. Clickbox cannot infer a past UUID from today's table. Upgrade all runners before accepting a replacement because earlier clients cannot read identity acknowledgements.

Clickbox supports the journal layouts created by published releases. It never alters an existing journal. To record durations in a journal without the `duration_ms` column, run `ALTER TABLE clickbox.migrations ADD COLUMN IF NOT EXISTS duration_ms Nullable(UInt64)` with your journal's name. For a legacy project, run it on `_clickbox_migrations` in each target database. Durations start with the next event. Earlier rows keep working without one.

Clickbox compares the visible row count across all projects with `system.tables.total_rows` before reading migration or backfill history. A mismatch after a second check or missing totals stops the command. Check for row policies and concurrent writes. This check cannot detect a policy that currently hides no rows.

To store the journal somewhere other than `clickbox.migrations`, see [configuration](configuration.md#project-configuration).
