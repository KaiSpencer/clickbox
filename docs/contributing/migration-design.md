# Migration design

[Project spec](project-spec.md) · [Architecture](architecture.md) · [POC 1](poc-1.md) · [User guide](../migrations.md)

These notes describe the intended product, including work beyond the current CLI. The [migration guide](../migrations.md) documents what ships today.

Keep the single-writer constraint until cross-process coordination is tested. Multiple statements have no atomicity or exactly-once guarantee.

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

Generate, adopt, reconcile and the desired schema create objects in one order, from `order.ts`: tables, then ordinary views, each after the views that it reads, then materialized views. Plans and approval tokens hash the SQL in that order, and adoption compares a saved baseline with it. Never move objects that Clickbox already accepts, not even a refreshable view behind the one in its `DEPENDS ON`.

ClickHouse freezes the columns and types of an ordinary view when it creates the view, and converts what the query returns to them without an error. After each migration that could leave a view behind, replay compares the frozen columns with those of the query. A migration is the unit, because a later statement in it can replace the view.

Generate has to write what replay would otherwise refuse. It drops a view first only if ClickHouse or replay would refuse a table change while the view exists, readers before what they read. All other views are replaced in creation order after the table changes. A view needs replacing if its definition differs, or if it reads a changed view by position. The column list stays out of the statement unless `schema/` declares it, because a rendered list would freeze the old types.

Adoption replays the baseline twice, with the column lists of the live views and without them. The first proves that the baseline matches the target. The second shows which views are older than their tables.

`CREATE OR REPLACE VIEW` deletes whatever has the name, including a table with rows. The planned UUID goes into the attempt, and the runner reads the name again between the `started` event and the request. ClickHouse has no conditional form, so a small race remains and the user docs say so. After a lost response, only a new UUID with the intended definition proves that the statement ran. The old UUID proves nothing without a recorded exception, so the attempt stays blocked and the statement is never sent again.

Within a command, one chDB session replays the history once and continues when the expected schema only gains statements, so approval, preflight and the final check compare the live target with one expectation. The cache holds only that expected schema. Anything read from the target (definitions, identities, journal, mutations and grants) is read again at every step and never kept.

Preserve original engine arguments, cluster clauses and settings for comparison and deployment. A separate embedded adapter may map supported replicated engines to local equivalents or substitute fixture sources. Allow typed engine overrides that inherit columns and expressions. Report adaptations and unverified behavior. If the original semantics cannot be reconstructed, require an explicitly isolated compatible server for verification or block the affected diff. Never derive production changes solely from adapted DDL.

## CLI behavior

| Operation | Contract |
| --- | --- |
| `npx clickbox migrate create` / `generate` | Scaffold SQL or calculate a reviewed diff. Resolve ambiguous renames interactively or through explicit hints. Fail unattended generation on ambiguity. |
| `npx clickbox migrate status` / `plan` | Show history and progress in status. Explain ordered SQL, affected objects, risks, dependencies and blockers in plan. Both are read-only. |
| `npx clickbox migrate check` / `check` | Validate history and replay. Project checks also report affected queries, changed result types and materialized view dependencies. |
| `npx clickbox migrate apply` | Revalidate the plan, enforce approvals and [backfill prerequisites](backfill-design.md#deployment-dependencies), then execute in order. |
| `npx clickbox migrate rebase` | Reconcile unpublished changes against a trusted base, replay and compare the result. Refuse to rewrite started history or guess publication status. A backfill gate opened before its migration ran, so gates of applied migrations do not matter, unless their job now requires the migration that moves. That order could never run on a new target. Refuse while another migration is pending, because the end would be after it, and advise a position that keeps the order. Refuse to move a migration that has its own gate, because its job would then run after every applied migration. Comparing table names cannot prove that this works, and running or analyzing the SQL of a job can read the target, even through an embedded engine. |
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

Two cases are still made safe, because a mistake there loses or duplicates rows without an error: two processes that apply the same `EXCHANGE TABLES`, and a swap or a second run that overlaps a backfill. Each process appends its started event, waits for the acknowledgment and only then reads what the others wrote. Of two processes, the one that appends later therefore sees the other. A process that stops records `failed`, which only it can do, because it owns the attempt and has sent nothing. If a read fails, it sends nothing. If recording `failed` fails, the attempt stays unresolved.

### Why a backfill cannot write after a swap

A backfill inserts by table name, so after a swap its rows would go to the wrong table. Every insert follows these steps:

1. Append `started` for the batch.
2. Read this job's rows for the batch and for `verified` (`checkOtherRuns`). Stop if another run has an attempt for the batch, or if the job is verified.
3. Before the first insert of the process, read the migration journal (`checkMigrations`). Stop if it has an attempt that was not there when the process began.
4. Insert, then append `succeeded`.

A swap appends its own `started`, then reads the migration journal (`soleAttempt`), then the whole backfill journal (`checkUnfinished`), and only then sends `EXCHANGE TABLES`. It continues only if every job in that journal is finished: a `verified` row, exactly one acknowledged attempt per batch, and nothing open.

Take any insert and any swap that is sent, and compare the insert's `started` row with the swap's read of the backfill journal:

- **The row was there.** The job was finished, so this attempt was either acknowledged, and the insert ended before the swap, or `failed`, and it was never sent or wrote nothing. An open attempt stops the swap, however long the process stalls between steps 1 and 4.
- **The row came later, and the job had other rows.** The job was finished, so its `verified` row was there before this `started` row. Step 2 sees it and stops.
- **The row came later, and the job had no rows.** This is then the first attempt of the job, so also the first of its process, and step 3 runs. The swap's `started` row is older than this row, so step 3 sees it. If it was already there when the process began, then either the swap was open and the process refused to begin, or the swap was over and the process read the tables after it.

With several workers, step 3 runs for every batch until one has passed it. A batch that skips it therefore started its insert after a row of the job was there with no swap in sight. A later swap finds that row and the first two cases apply.

Two runs of one job with the same job files cannot both insert a batch either. Both append `started` before they read, so the later one sees the earlier one, unless that one is `failed` and sent nothing. Both can stop. The next run then continues, because neither attempt counts. Workers of one process never share a batch, so they do not stop each other.

This compares batches by their path. If somebody deletes the job and creates it again with other ranges while an old run is stalled, the old run can write the same rows under the path of another batch. The job is then `blocked`, because its rows have two digests, but the rows are there twice. End every run of a job before you delete its files.

The other rows of a job do not insert anything:

| Row | Why it cannot hide an insert |
| --- | --- |
| `verified` | A run writes it after it has seen every batch acknowledged. If another attempt is open or acknowledged for any batch, the job is not finished, whatever this row says. Two runs can both write it. They count if both have the digest of the job. |
| `reverified` and a check of one batch | They only read, so two runs can both write one. The job must still have a `verified` row and one attempt per batch. |
| `succeeded` from `backfill resolve` | It needs proof from the query log that this insert has ended. |
| `failed` after an insert was sent | It needs an answer from the server that proves that nothing was written. |
| Pause and resume requests | They are not part of the state of a job. |

The argument relies on three things:

- **An acknowledged append is visible to every later read.** On one server this holds, because the journals are `MergeTree` tables and appends use `async_insert = 0`. Journal reads set `select_sequential_consistency = 1`. That is enough on ClickHouse Cloud, where swaps are not supported anyway. A `ReplicatedMergeTree` journal needs quorum inserts for the same guarantee, and Clickbox does not use them, so every process must connect to the same server.
- **Every process has these checks.** An older version does not look for the others.
- **The journal shows the job.** A project with another ID has rows of its own that nobody else reads. A job without files in the checkout is left to the approval, so the user must know that it is not running.

It covers only `EXCHANGE TABLES`. A rename or drop does not look for running backfills.

## Design influences and future work

[Drizzle](https://orm.drizzle.team/docs/upgrade-v1) informed the directory layout, [Kysely](https://github.com/kysely-org/kysely/blob/master/src/migration/migrator.ts) the source boundary and ordering checks, and [Reylo](https://reylo.dev/docs/migrate/cli) the separation of reviewable history and deployment. Clickbox owns its planner and execution semantics.

Distributed locking, automatic rollback and general history repair remain out of scope. Review the source and journal formats before any production compatibility commitment.

[Managed backfills](../backfills.md) are a first-class feature with a separate execution lifecycle. Migration planning will surface historical data concerns for incremental materialized views. Applying a generated schema migration will never automatically launch a backfill.
