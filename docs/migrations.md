# Forward SQL migrations

[Project spec](project-spec.md) · [Architecture](architecture.md) · [POC 1](poc-1.md)

## Try the current POC

Use a disposable database and one writer. Run `nub run build:tools` from this checkout, then use `nub run clickbox` in place of `npx clickbox`. In a new project, run `npx clickbox migrate create initial`. Commit the generated `migrations/.clickbox.json` with the SQL. You can also run `npx clickbox migrate init` first to create just the UUID.

Paste this into the generated `migration.sql` file.

```sql
CREATE TABLE events (id UInt32) ENGINE = MergeTree ORDER BY id;
ALTER TABLE events ADD COLUMN country String;

CREATE TABLE totals (country String, n UInt64) ENGINE = Memory;
CREATE MATERIALIZED VIEW country_counts TO totals AS
SELECT country, count() AS n FROM events GROUP BY country;
```

```sh
npx clickbox migrate check
# Set CLICKBOX_URL to a disposable ClickHouse database for the following commands.
npx clickbox migrate plan
npx clickbox migrate apply
npx clickbox migrate status --json
npx clickbox migrate apply
```

Offline replay should validate four statements. The read-only plan shows their SQL and calls out historical coverage for the view. A second apply should report `Up to date`. Use `npx clickbox check` to validate application queries against the same offline schema. Pass a migrations directory after the command arguments to override discovery. Use `--json` for automation. Plan output includes SQL, so treat it as sensitive.

The current runner accepts a restricted subset of local Memory and MergeTree tables, plain column additions, single-source incremental views with an explicit destination and literal inserts. Both execution modes validate the full source before dispatch. Only use trusted SQL. A migration can stop after partial execution. Inspect uncertain attempts manually and recreate disposable fixtures instead of retrying blindly.

New projects use `clickbox.migrations` scoped to the project UUID and current database. First apply needs permission to create the journal database and table. Existing POC projects without an identity retain their numbered single-statement layout and `_clickbox_migrations` history. Never replace a lost UUID with a freshly generated one.

## Adopt an existing database

Set `CLICKBOX_URL` to the existing database. In a fresh project, run the following command with the names you own. Omit all `--table` flags to export every visible application table and view in the selected database. Review the object list carefully because the server may hide objects from your account.

```sh
npx clickbox migrate adopt --table events --table totals --table country_counts
```

ClickBox reads metadata, orders tables before views and replays the exported DDL in disposable chDB. It writes one native SQL file per object under `schema/` alongside `migrations/`, a timestamped `_adopt/migration.sql` baseline and the project UUID. It refuses to overwrite a schema directory or existing migration history. No rows are copied and no target writes occur. Review the generated definitions for sensitive literals and environment-specific details before committing them.

Use the same committed baseline and project ID in each environment. Keep schema changes paused while verifying the target.

| Target | Command | Result |
| --- | --- | --- |
| Existing database matching the baseline | `npx clickbox migrate adopt --apply` | Verify the recorded objects and append one adoption event without running application DDL |
| Empty database | `npx clickbox migrate apply` | Create the tables and views, then run later migrations |
| Missing or mismatched objects | `npx clickbox migrate adopt --apply` | Stop before recording the baseline. Check the selected database and reconcile differences manually. |

After recording, use `npx clickbox migrate status` and normal `npx clickbox migrate apply` for subsequent changes. If a baseline object already exists, regular plan and apply stop before creating other baseline objects. Unrelated objects stay outside the baseline. The runner reads the committed migration SQL. After editing the exported files, generate a migration before deployment.

**Current limits.** Adoption supports a single selected database and the runner's supported table and view subset. That covers Memory, MergeTree and ReplacingMergeTree tables, with or without a version column, and materialized views that write `TO` a table. Adoption refuses ordinary views, dictionaries, other engines and materialized views with an inner table or a `DEFINER` clause. It also refuses tables with column codecs, `TTL`, `MATERIALIZED` or `ALIAS` columns, a table comment or non-default `SETTINGS`. The error names each object and the reason. Objects your account cannot see are left out of the baseline without a warning, so adopt with an account that can see the whole database. Include the destination and either select the source or pull it as an external contract first. Exclude unsupported engines and ordinary views by selecting specific objects. Local database qualifiers are removed so the target database can have a different name. Verification compares the server-rendered definitions conservatively, so formatting or version differences can require review even when schemas are equivalent.

## Generate and review changes

Keep one native CREATE statement per file under `schema/`, next to `migrations/`. Start with the files from adoption or write them yourself. Keep the full desired set of managed objects in that directory. Leave it absent for a migration-only project.

```sh
npx clickbox migrate generate add_country --preview
npx clickbox migrate generate add_country
npx clickbox migrate check
npx clickbox check
npx clickbox migrate plan
npx clickbox migrate apply
```

Generation compares chDB replay of history with the desired definitions. It replays the candidate SQL and checks the result before writing a migration. Commit both sides of the change. The disposable DDL cache in `.clickbox/` can be deleted. Run `npx clickbox migrate check` to catch a missing migration and `npx clickbox check` to catch broken application queries.

- For ambiguous column renames, choose interactively or pass `--rename events.label=title`. Types must match. For an intentional drop and add, pass `--no-rename` and review the data loss before adding `--allow-destructive`.
- Review stored data loss before passing `--allow-destructive` to generation. To replace an incremental view while retaining prior results, also pass `--preserve-history`. Rows already in the destination keep the old transformation. Pause writes across view replacement. See [managed backfills](backfills.md) for historical coverage.
- For destructive deployment, review the live plan and run `npx clickbox migrate apply --confirm <token>`. Replan if the target or SQL changes. Tokens provide stale-plan detection. Serialize writers externally.

### Native table changes

| Desired change | Generate and review |
| --- | --- |
| Add a column with a literal default | Review the value read for historical rows. |
| Set, change or remove a default | Plan and confirm. Parts without a stored value may read differently. This does not materialize old values. |
| Widen an integer | Preview, then generate with `--allow-rewrite`. Plan and confirm the deployment. |
| Rename a table | Pass `--rename-table events=archive`. Keep its definition identical and make other edits separately. Update callers of the old name. |
| Drop a table | Pass `--drop-table archive --allow-destructive`. Verify backups before confirming deployment. A forward revert cannot restore rows. |

Repeat table flags for independent changes. Missing definitions alone never authorize deletion. Keep at least one desired object. Generation verifies the exact migration by replaying it and requiring an empty second diff. Inspect `changes` in JSON for compatibility, stored data impact and approval requirements. Run `clickbox check` separately for application queries.

Use quoted string literals for String and decimal integer literals in range for signed or unsigned 8, 16, 32 and 64-bit integers. Function defaults and computed columns are unsupported. Widening keeps signedness and is limited to ordinary non-key MergeTree columns. Preserve defaults during widening. Change defaults separately. Use replacement columns and verified backfills for other conversions. Handwritten migrations follow the same admission rules.

Table renames and column modifications require nonzero table UUIDs. For a live rename made outside ClickBox, restore the original name before generating the rename. Schema acceptance cannot prove the previous identity. The runner checks the visible view metadata on the server, including explicit materialized-view destinations. Grant metadata visibility for dependent objects and review dependencies outside the account’s visibility separately.

Type rewrites run synchronously during migration application. The CLI allows 30 minutes of inactivity for synchronous column modifications. ClickHouse sends no response bytes while a rewrite runs, so a proxy or load balancer with a shorter idle limit closes the connection before the rewrite finishes. The rewrite still completes on the server. Borrowed clients retain their own timeout. If acknowledgement is lost, inspect `system.mutations` and `system.query_log`. Resolution requires an exact successful synchronous query record and no outstanding or failed mutations on the table. Missing evidence leaves the attempt blocked. Use journaled migrations for rewrites. Review dependent views before changing their tables and pause ingestion across replacement.

### When a table needs rebuilding

New definitions can use simple identifier or tuple keys and partitioning by `toYYYYMM(date_column)`. Changes to existing sorting, primary and partition keys, engines or key columns require a reviewed rebuild. No approval flag enables automatic reconstruction.

1. Create a side-by-side replacement. Plan explicit column mappings and conversions.
2. Pause ingestion or establish a separately verified delta strategy. Copy bounded batches where [managed backfills](backfills.md) fit.
3. Verify coverage, counts and value invariants. Review views, queries and writers before cutover.
4. Coordinate the cutover separately with the operator. Retain the original table for recovery and reconcile managed history before resuming deployment.
5. Clean up only after validation and separate destructive approval. ClickBox never starts a copy or swaps tables during generation.

The supported subset includes simple Memory, MergeTree and ReplacingMergeTree tables, column additions, drops and renames, literal inserts and single-source incremental materialized views with explicit destinations. Local replay can adapt supported ReplicatedMergeTree and ReplicatedReplacingMergeTree definitions for chDB. This tests logical SQL only. Deployment rejects unsupported replication and distributed DDL.

## Ownership, drift and recovery

Use `npx clickbox schema pull --external --table upstream` to capture a read-only contract in `external/`. Review the preview before confirming a changed contract. Keep external definitions out of managed history. Unrelated objects stay outside the comparison.

`npx clickbox schema diff` compares the applied prefix with live metadata and exits nonzero on drift. Finish or set aside pending work before reconciliation. Each command below previews first. Review the SQL, then repeat with `--confirm <token>` and, where required, `--allow-destructive`.

| Command | Effect |
| --- | --- |
| `npx clickbox schema accept` | Capture supported live changes as a forward migration and record it on this target. Update desired SQL to match. |
| `npx clickbox schema restore` | Apply corrective SQL to return managed objects to the recorded state. |
| `npx clickbox schema push` | Apply desired SQL directly to a disposable target. This bypasses history and can leave drift. |

Use `npx clickbox migrate status --json` to inspect a blocked attempt. A direct permission rejection on the target table records a failed attempt when ClickBox recognizes the server response. Grant the missing permission and rerun `npx clickbox migrate apply` with the same files. You can also edit a fully rejected migration. The first successful statement pins the entire migration checksum. ClickBox skips earlier acknowledged statements. Other server errors, ambiguous responses and interrupted writes stay blocked.

New journals include server timestamps, a checksum version, the attempt ID used as the statement query ID and elapsed milliseconds for completed migration attempts. Existing journals keep their original columns.

Clickbox supports the journal layouts created by published releases. It never alters an existing journal. To record durations in a journal without the `duration_ms` column, run `ALTER TABLE clickbox.migrations ADD COLUMN IF NOT EXISTS duration_ms Nullable(UInt64)` with your journal's name. For a legacy project, run it on `_clickbox_migrations` in each target database. Durations start with the next event. Earlier rows keep working without one.

Inspect partial failures before continuing. `npx clickbox migrate resolve <attempt-uuid>` only records an uncertain DDL operation when the live schema proves the expected transition. Uncertain inserts stay blocked. For unpublished branch work, preview `npx clickbox migrate rebase <migration-directory-name>` against a trusted target, verify the migration is unpublished everywhere and repeat with the confirmation token. Use `npx clickbox migrate revert <migration-directory-name>` for a supported forward correction and update desired SQL. Reverting schema cannot recover deleted rows.

## Compare application contracts
Use these commands before generating a migration. They evaluate the same saved application SQL against each selected schema. They never apply changes to a target or write a migration or journal.

```sh
npx clickbox check --source desired
npx clickbox check --source desired --compare history
npx clickbox check --source desired --compare live --json
npx clickbox check --source desired --compare history --fail-on-change
```

The CLI overrides the [editor source](editor.md#preview-saved-schema-changes) for one run. Choose one of `--source`, `--offline` or `--live`. A comparison needs a desired candidate. History replays all local migrations. Live uses read-only metadata for objects named by the project and requires `CLICKBOX_URL`. Use an account with visibility into all managed objects. Objects hidden by database permissions can look absent.

For example, change an ordinary non-key `workspace_id` column in a MergeTree table from `UInt32` to `UInt64`. A direct SELECT and a bulk insert listing that column change from `number` to `bigint`. A single-row insert with `{workspaceId:UInt32}` fails validation until you change its binding to `UInt64`. Update callers to pass values such as `42n`. Review downstream materialized views for conversions into narrower columns. If the change qualifies for [integer widening](#native-table-changes), generate it with `npx clickbox migrate generate widen_workspace --allow-rewrite`. Run `npx clickbox migrate check` and repeat the history comparison to verify that the new migration reproduces the desired schema. For replicated engines adapted during local replay, `columnsOnly` lists tables whose engine and replication settings cannot be compared. Dependency reports are conservative and do not establish historical data safety. Dynamic projections remain indeterminate.

JSON comparisons add a versioned `impact` object containing the baseline, candidate, schema differences, file contracts, affected views, limitations and summary. Exit 0 means candidate checks passed. Exit 1 means candidate validation failed or `--fail-on-change` found a changed contract, including SQL-only changes. Strict mode compares successfully inferred contracts on both sides. Fixed queries, indeterminate dynamic projections, schema-only changes and view review notes do not trigger it. Exit 2 indicates invalid input, an unavailable baseline or incomplete metadata analysis. Use `migrate check` separately to verify that migrations reproduce the desired schema.

### Try it in the playground

The [playground](https://clickbox-dev.vercel.app/playground/?demo=impact) runs the same comparison and `migrate generate --preview` in the browser on chDB-WASM, which reports ClickHouse 26.5.1.1. Edit the saved schema SQL to see how each saved query, insert and materialized view changes, the generated migration with its risks or refusal, and the matching CLI report. These results are previews. Nothing runs against the sample rows until you apply. The in-browser tables use the Memory engine, so apply only runs statements that behave there as on MergeTree: adding a column without a default, lossless integer widening, creating, dropping or renaming tables, and creating or dropping views. Defaults, column renames and column drops stay preview only. The guided example widens `spans.duration_ms` to `UInt64` and repairs the affected insert and its TypeScript callers.

## ClickHouse Cloud

Migrations, drift checks, adoption and backfills support ClickHouse Cloud. Write `ENGINE = MergeTree` as usual. Cloud stores such tables as SharedMergeTree and reports `SharedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')`. ClickBox reads exactly these server-chosen arguments as the logical engine, for example `MergeTree` or `ReplacingMergeTree(ver)`, wherever it inspects live metadata. Adopted schema files and baselines keep the portable form, so one committed baseline works on Cloud and on a self-hosted server. Any other Keeper path or replica name still appears as drift or an unsupported engine. Migrations that name Shared or Replicated engines are still rejected.

A Cloud service can route each request to a different replica.

- Approval tokens bind to the UUID of the journal table, which every replica shares, and the current database. Migration and schema change approvals also include the UUIDs of the managed objects, so replacing a table invalidates an earlier approval even when its definition is unchanged. Before the first apply creates the journal, tokens fall back to the server UUID, so replan if a confirmation is reported as stale.
- Journal and backfill pause reads use `select_sequential_consistency = 1`, so an acknowledged event is visible from any replica.
- The single-writer rule still applies. Run one CLI process per target.

To check a release against Cloud, create a disposable development service and run the migration and backfill end-to-end tests against it. The tests create and drop `cb_*` databases and write to `clickbox.migrations` and `clickbox.backfills`. They also create Memory tables, whose rows exist on one replica only, so use a service with a single replica.

```sh
nub run build:tools
export CLICKBOX_E2E_URL='https://default:PASSWORD@HOST.clickhouse.cloud:8443'
node_modules/.bin/vitest run --project e2e e2e/migrations.e2e.test.ts e2e/backfill.e2e.test.ts
```

## Long-running statements

ClickBox never retries a statement whose response was lost. The CLI connection therefore waits for slow migrations and backfill batches. It allows up to 30 minutes without response bytes for synchronous column modifications and an hour for other migration and backfill work (`request_timeout=3600000`). It asks ClickHouse for a progress header every 10 seconds. ClickHouse sends one only as a statement reads blocks of rows, which keeps the socket and most load balancers active during a long read, such as a backfill batch or a verification over a large table. It sends nothing while a statement waits on a synchronous column modification or on a materialized view, so that work must finish within the idle limit of any proxy in between. It accepts up to 1 MiB of these headers, several hours of progress. Query parameters in `CLICKBOX_URL` override the defaults, for example `?request_timeout=600000` or `?clickhouse_setting_http_headers_progress_interval_ms=5000` behind a proxy with a shorter idle timeout. The client logs a warning for each overridden value. Live analysis keeps the client's 30 second timeout and its own server-side limits.

If the connection still drops, the attempt has an unknown outcome and blocks further runs. Check `system.query_log` for the attempt's query ID before continuing.

## Project size

ClickBox is measured on a project with 500 tables, 25,000 columns, a history of 2,000 migration statements and a 1,000-batch backfill. Every command completes correctly at that size. On a recent laptop, the commands that replay the history, such as `migrate check`, `migrate plan` and `schema diff`, take 5 to 15 seconds. Applying the whole history to an empty database takes under a minute. Time grows with the number of schema-changing statements in the history.

Two shapes need care:

- A long run of `ADD COLUMN` statements on one table replays much more slowly, because each one costs time in proportion to the table's width. A history of 5,000 on a single table takes from 7 to about 20 minutes per command.
- When a destructive change is pending, one request carries every managed table name in its URL. That is about 9.5 KB at 500 tables, more than the 8 KB that some proxies accept by default. Raise that limit on any proxy between the CLI and ClickHouse.

## Optional project configuration

The CLI loads trusted code from `clickbox.config.ts` in the working directory (the selected project root for `check`). Use a Node version that supports TypeScript imports. Keep the mapper's TypeScript project settings aligned separately.

```ts
import { defineConfig } from "clickbox"

export default defineConfig({
  migrations: "db/migrations",
  journal: "ops.migrations",
})
```

Create a custom journal database first. Apply stops before writing anything if it is missing. The default journal database is created on first use. Schema, external contracts and backfill directories are siblings of the migrations directory.

## Target design

The remaining sections describe the intended product, including work beyond the current CLI. Keep the single-writer constraint until cross-process coordination is tested. Multiple statements have no atomicity or exactly-once guarantee.

## Project and source format

```text
db/
  schema/
    ingestion/events.sql
    analytics/daily_stats.sql
  external/
    upstream/users.sql
  migrations/
    .clickbox.json
    20261218090000_initial/
      migration.sql
    20261218100000_daily_stats/
      001_destination.sql
      002_view.sql
  backfills/
    rebuild_daily_stats/
      backfill.sql
      verify.sql
```

`init` or `adopt` creates a stable project UUID in the committed `migrations/.clickbox.json`. One ordered history covers related databases. Support native `CREATE DATABASE`, qualified references and the configured default database for unqualified names. Share optional typed `clickbox.config.ts` settings across the CLI, mapper and editor.

Developers can write migrations directly or maintain a desired schema in native SQL. Discover schema files recursively and order objects by dependency. File moves alone produce no DDL. Migration order, by contrast, is explicit. Use UTC timestamp directories and either a single `migration.sql` by default or numbered SQL files. Reject mixed layouts, duplicate prefixes and malformed entries before dispatch.

Each file can contain multiple statements. Identify a statement by migration, relative file path and ordinal. Preserve source ranges and submit the validated SQL bytes. Use ClickHouse-aware boundaries and reject ambiguous input before execution, especially inline data. Never split on raw semicolons.

A migration is the review unit. A statement is the execution and recovery unit. Example seed data uses ordinary INSERT statements in the fixture project. Never add sample data to a user's database by default.

Use SHA-256 over UTF-8 SQL with CRLF normalized to LF. Record the checksum scheme version. Also record a digest of each directory's ordered paths and checksums at first execution. Once started, the directory is immutable, including its remaining files. Fix an applied schema with a new migration.

## Adoption and ownership

1. `npx clickbox migrate adopt` previews selected databases and objects, resolves dependencies and writes native schema files plus a replayable baseline. It makes no target writes. Exclude system objects and ClickBox metadata. Review exported definitions for secrets and environment-specific settings before writing files.
2. On an existing target, `adopt --apply` checks the committed baseline against the selected live objects before recording it without executing baseline DDL. Block mismatches and incomplete inspection. Verify each environment independently. On an empty target, use normal migration application.
3. Include and exclude patterns limit scope. Widening a pattern cannot silently claim existing objects. Removing an object from scope never implies a drop. Block changes outside ownership, including a database drop that would remove unmanaged children.
4. Capture referenced external definitions as native SQL under `external/` for offline analysis. Refresh explicitly with `npx clickbox schema pull --external`. Report incompatible dependency changes and block affected operations. Never generate deployment DDL for external objects.

## Schema comparison and replay

Keep four inputs separate. Generate compares the desired schema with all committed migrations replayed in order. Drift detection compares live managed objects with the successfully applied prefix on that target. The journal alone cannot establish either comparison. Resolve interrupted attempts before treating a partial migration as drift.

Cache reconstructed states locally under ignored `.clickbox/`. Invalidate from the first changed migration and include external definitions, configuration, engine version and adapter version in cache identity. A cold replay must give the same answer. Never run operational backfills or arbitrary data writes during schema reconstruction.

Preserve original engine arguments, cluster clauses and settings for comparison and deployment. A separate embedded adapter may map supported replicated engines to local equivalents or substitute fixture sources. Allow typed engine overrides that inherit columns and expressions. Report adaptations and unverified behavior. If the original semantics cannot be reconstructed, require an explicitly isolated compatible server for verification or block the affected diff. Never derive production changes solely from adapted DDL.

## CLI behavior

| Operation | Contract |
| --- | --- |
| `npx clickbox migrate create` / `generate` | Scaffold SQL or calculate a reviewed diff. Resolve ambiguous renames interactively or through explicit hints. Fail unattended generation on ambiguity. |
| `npx clickbox migrate status` / `plan` | Show history and progress in status. Explain ordered SQL, affected objects, risks, dependencies and blockers in plan. Both are read-only. |
| `npx clickbox migrate check` / `check` | Validate history and replay. Project checks also report affected queries, changed result types and materialized view dependencies. |
| `npx clickbox migrate apply` | Revalidate the plan, enforce approvals and [backfill prerequisites](backfills.md#deployment-dependencies), then execute in order. |
| `npx clickbox migrate rebase` | Reconcile unpublished changes against a trusted base, replay and compare the result. Refuse to rewrite started history or guess publication status. |
| `npx clickbox migrate revert` | Propose a new forward migration. Preserve intervening changes and flag lost data or ambiguous inverses for manual resolution. |
| `npx clickbox schema diff` | Block deployment on managed drift. Offer a reviewed forward migration to accept verified live changes or a target-specific repair plan to restore the recorded state. Never replay already accepted changes on that target. |
| `npx clickbox schema push` | Preview a direct development sync and require explicit confirmation. Leave migration history unchanged and report resulting drift. |

Require separate destructive approvals at generation and deployment. Bind approval to the reviewed changes and target where applicable. Distinguish irreversible loss from expensive work. Provide structured JSON diagnostics and an actionable recovery path for blockers.

## Module boundary

Keep migration decisions in the workspace's migrations package. The CLI supplies configuration and renders results. It never queries journal internals.

| Component | Responsibility |
| --- | --- |
| Source | Load and validate immutable statement bytes from disk or a test fixture |
| Journal | Read ordered attempts and append acknowledged events for the target database |
| Planner | Pure comparison of the source and observed journal, returning pending work or blockers |
| Executor | Revalidate a plan, run one statement at a time and record outcomes |
| Migrator | Effect service exposing status, plan and apply with typed failures and a structured report |

Use Effect Schema for journal records and tagged outcomes. Provide filesystem and ClickHouse implementations through Layers. The pure planner must be testable with in-memory values. Keep schema snapshots separate from the journal. A clean history does not prove the live schema has no drift.

## Plan before writing

1. Load the entire source and journal. A missing journal on a new target means empty history. Permission or connection failures must never be interpreted as empty history.
2. Require completed migrations to form an exact prefix. Block missing, edited, renamed or reordered history, including an earlier timestamp introduced by another branch. The only acceptable incomplete directory is the next one with a verified completed statement prefix.
3. Report completed and pending statements, known failures and unresolved attempts. Status and plan are read-only. A fresh plan must not create the journal.
4. Bind a plan to the target, source digest and journal revision. Before apply, re-read and reject stale plans. Apply the validated bytes. Create the journal on first apply and treat an empty plan as a no-op.

Reject invalid source and dependency cycles before writing. At a runtime failure or unmet prerequisite, stop in order and report completed work, the blocker and the next safe action.

## Execution and recovery

Use a configurable append-only journal defaulting to `clickbox.migrations`. Scope reads and writes by project UUID. Each event includes format version, migration and statement identity, digests, attempt ID, ClickHouse query ID, phase and timestamp. Record duration and a sanitized error code when available. Resolve attempts by identity and explicit transitions. Do not rely on timestamp order or background table merges for uniqueness.

| Observed state | Runner action |
| --- | --- |
| No attempt | Append a started event and wait for acknowledgment before submitting SQL |
| Started, server acknowledges completion | Append succeeded and wait for acknowledgment before advancing |
| Proven rejection before execution | Record failed, stop and report the reason |
| Timeout, interruption, lost response or possible partial write | Record unknown if possible and stop |
| Started without a terminal event | Treat as unknown on the next run, including a crash after SQL success |
| Succeeded with matching history | Skip that statement |
| Conflicting events or changed digests | Block execution |

A failed journal write before dispatch means no SQL is sent. A failed journal write after dispatch leaves the attempt unresolved. Never infer that an INSERT was harmless from a transport failure or a query ID. Disable automatic write retries. Initially restrict execution to tested synchronous operations. Defer asynchronous mutations and distributed DDL.

**Recovery example.** The table creation succeeded, then the connection dropped during the seed INSERT. The next plan reports the table as complete and the INSERT as unresolved. It prints the attempt and query IDs. An operator must inspect the target before deciding whether the data landed. POC 1 stops here. Reconciliation commands, their evidence requirements and auditing need a separate design. Recreate a disposable fixture database for a clean test run.

Only one migrator may run per target. Serialize calls within a runner and require external serialization across processes. Stale-plan detection does not provide a distributed lock. Do not advertise concurrent deployment support.

## Design influences and future work

[Drizzle](https://orm.drizzle.team/docs/upgrade-v1) informed the directory layout, [Kysely](https://github.com/kysely-org/kysely/blob/master/src/migration/migrator.ts) the source boundary and ordering checks, and [Reylo](https://reylo.dev/docs/migrate/cli) the separation of reviewable history and deployment. Clickbox owns its planner and execution semantics.

Distributed locking, automatic rollback and general history repair remain out of scope. Review the source and journal formats before any production compatibility commitment.

[Managed backfills](backfills.md) are a first-class feature with a separate execution lifecycle. Migration planning will surface historical data concerns for incremental materialized views. Applying a generated schema migration will never automatically launch a backfill.
