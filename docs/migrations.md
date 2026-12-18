# Forward SQL migrations

[Project spec](project-spec.md) · [Architecture](architecture.md) · [POC 1](poc-1.md)

**Design review draft.** The first runner targets one writer and one ClickHouse database. It applies committed SQL in order and reports exactly where execution stopped. It cannot promise an atomic transaction across statements or exactly-once delivery.

## Source format

```text
migrations/
  20261218090000_create_workspaces/
    001_create_table.sql
  20261218090100_create_events/
    001_create_table.sql
    002_add_column.sql
  20261218090200_seed_example/
    001_workspaces.sql
    002_events.sql
```

Use a UTC timestamp and slug for each directory, then a zero-padded sequence and slug for each statement. Reject duplicate timestamps, duplicate sequence numbers and malformed entries before execution. Sort by the numeric prefixes. Keep one complete, native SQL statement per file. Allow comments, semicolons in literals and an optional trailing terminator. Reject multiple statements and unsupported forms without splitting on raw semicolons.

A migration is the review unit. A statement is the execution and recovery unit. Example seed data uses ordinary INSERT statements in the fixture project. Never add sample data to a user's database by default.

Identify each statement by its relative path within the migration root. Propose SHA-256 over UTF-8 SQL with CRLF normalized to LF. Record the checksum scheme version. Also record a digest of each directory's ordered paths and checksums at first execution. Once started, the directory is immutable, including its remaining files. Fix an applied schema with a new migration.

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

The CLI proposals are `clickbox migrate create <name>`, `status`, `plan` and `apply` under the same command group. Creation scaffolds a directory and first SQL file. Applying stops at the first blocker or failure and exits unsuccessfully with the statement path and recovery guidance.

## Execution and recovery

Use an append-only journal, provisionally `_clickbox_migrations`. Each event includes format version, migration and statement identity, digests, attempt ID, ClickHouse query ID, phase and timestamp. Record duration and a sanitized error code when available. Resolve attempts by identity and explicit transitions. Do not rely on timestamp order or background table merges for uniqueness.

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

Defer schema diff generation, baselining existing databases, rollback automation, distributed locking, history repair and backfills. Review the source and journal formats before any production compatibility commitment.
