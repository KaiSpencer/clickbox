# Migrations

Manage your ClickHouse schema in native SQL. Edit your table definitions, let Clickbox write the migration, check it offline, then apply it.

A migration is a SQL file that changes your database. Clickbox runs them in order and records each one in a journal, a table on your database that tracks what has been applied.

Already have a database? [Adopt it](existing-database.md) first.

> [!WARNING]
> Clickbox is pre-1.0. Try migrations on a disposable or staging database first.
>
> - Run one `clickbox` process per database at a time. There is no lock to stop two deployments overlapping.
> - A migration with several statements is not atomic. If one fails, earlier statements stay applied and Clickbox stops until you [resolve it](recovery.md).
> - Only [supported SQL](migration-reference.md#supported-sql) is accepted. Everything else is rejected before any statement runs.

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

To apply only this plan, pass --confirm 5d0c9f3be1a84e27760b
```

The plan calls out that a new materialized view only sees rows inserted after it exists. See [backfills](backfills.md) for the historical rows. The token on the last line is optional here. See [apply only the plan you reviewed](#apply-only-the-plan-you-reviewed).

Apply the plan and check the result.

```sh
npx clickbox migrate apply
npx clickbox migrate status
```

```text
4 applied · 0 pending
```

A second `apply` reports `Up to date`. Add `--json` to any command for automation. Plan output includes your SQL, so treat it as sensitive.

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

- `migrate check` fails when `schema/` and the migrations disagree. Run it in CI to catch a schema edit that is missing its migration.
- `clickbox check` [checks your application queries](checks.md) against the new schema.

Add `.clickbox/` to `.gitignore`. It holds a disposable cache that speeds up these commands.

## Changes that need a decision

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
| Change the query of an incremental view | Pass `--preserve-history`. The view changes in place and no insert is missed. Rows already in the destination keep the old transformation. |
| Change anything else about an incremental view | Pass `--allow-destructive` and `--preserve-history`. Clickbox drops the view and creates it again. Pause writes across the replacement. |
| Change a table that a view [replaces on a schedule](migration-reference.md#views-that-replace-their-table) | Pass `--allow-destructive`. Clickbox drops the view, changes the table and creates the view again. The new definition fills at the next refresh. |
| Change an ordinary view, or a table that it reads | No flag. Clickbox also replaces the views that read it, where needed. See [ordinary views](migration-reference.md#ordinary-views). Confirm the deployment. |
| Remove an ordinary view | Pass `--drop-view active_users`. Confirm the deployment. |
| Remove an incremental view | Pass `--drop-view country_counts --allow-destructive`. New source rows stop reaching its destination. Rows already there stay. |

Repeat the table and view flags for independent changes. Removing or renaming a file never drops anything by itself: name the table with `--drop-table` or the view with `--drop-view`. At least one desired object must remain. With `--json`, inspect `changes` for compatibility, stored data impact and approval requirements.

## Confirm destructive changes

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

## Apply only the plan you reviewed

Without `--confirm`, `apply` runs every pending migration unless one of them needs approval. A migration merged after your review runs too.

`migrate plan` prints a token for every plan that has something to apply. Pass it to `apply`, and nothing runs if the SQL or the target has changed since. The token is optional unless the plan contains sensitive changes.

The target is this database, its Clickbox history and the tables your migrations manage. The token does not cover rows, or whether a table described in `external/` was replaced by one with the same definition.

This suits a CI job that waits for approval:

1. One job runs `migrate plan`. The reviewer reads its output.
2. The reviewer starts the protected job with the token from that output.
3. The protected job runs `migrate apply --confirm "$PLAN_TOKEN"`. An empty token is refused, so an unset variable cannot apply an unreviewed plan.

With `--json`, `plan` returns the token as `token`. It also returns it as `confirmation`, but only when the plan needs approval. A job that plans and passes on `token` by itself has not reviewed anything.

A token covers one plan. If `apply` stops part way, or a migration has to wait for a [backfill](backfills.md), plan again for the rest. Once everything is applied, `apply` refuses a leftover token.

## When a table needs rebuilding

Changes to an existing sorting key, primary key, partition key, engine or key column require a rebuild. Clickbox reports the requirement and no flag enables automatic reconstruction. It never starts a copy or swaps tables unless you write that yourself.

1. Create a side-by-side replacement table. Plan explicit column mappings and conversions.
2. Pause ingestion or establish a separately verified delta strategy. Copy bounded batches with a [backfill](backfills.md) where it fits.
3. Verify coverage, counts and value invariants. Review dependent views, queries and writers before cutover.
4. Cut over in a separate migration with [`EXCHANGE TABLES`](migration-reference.md#swapping-two-tables), while writes are still paused. Keep the original table for recovery.
5. Clean up only after validation, with a separately approved destructive migration.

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

The journal is a table called `clickbox.migrations` on the target, scoped to your project ID and the current database. The first `apply` needs permission to create that database and table. The journal is append-only and a started migration is immutable. Fix an applied migration with a new one.

> [!NOTE]
> The project ID ties a checkout to its journal. If you lose `.clickbox.json`, restore it from version control. A freshly generated ID starts an unrelated history.

A project with no `.clickbox.json` uses the original layout of numbered single-statement files and a `_clickbox_migrations` journal table in the target database.

## Files that are not UTF-8

Clickbox refuses an SQL file with a byte that is not UTF-8. Reading it as text would turn the byte into the character `�`, and ClickHouse would store that instead. The error names every such file of the project at once, with the position of its first such byte. What to do depends on whether the file has already run.

**A file that has not run**, such as a new migration or a definition in `schema/`:

- If you want the byte itself in a string, write it as an escape, such as `'\xFF'`.
- If the file is text in another encoding, such as Windows-1252 or UTF-16, save it as UTF-8.

**A migration or a backfill that has already run.** Versions 0.1.0 to 0.9.0 did not refuse these files. They ran the text with `�` and recorded its checksum, so either change above would make Clickbox refuse the file as edited. Save the text that ran instead, once:

```sh
node -e "for (const f of process.argv.slice(1)) { const b = fs.readFileSync(f); if (buffer.isUtf8(b)) continue; fs.writeFileSync(f, b.toString()) }" "migrations/20260101000000_events/migration.sql" "backfills/counts/backfill.sql"
```

Put each file that the error names in double quotes, from the directory of your project. In a path with a `"`, `$`, `%` or a backtick, escape it as your shell needs. The checksum stays the same, and a file that is already UTF-8 is not written. Commit the result. `clickbox ci` accepts this change to a migration that is already on the base branch.

> [!WARNING]
> Do not use the command for a file that has not run. It would write `�` into your database.

The database has `�` too. If that is wrong, write the right value in `schema/` and [generate a migration](#generate-a-migration) that corrects it. Rows that already stored the character stay as they are.

## Next steps

- [Backfills](backfills.md) fill a new materialized view with historical rows.
- [Fix schema drift](drift.md) when a database was changed by hand.
- [Recover from failures](recovery.md) when a migration stops part way.
- [Migration reference](migration-reference.md) lists supported SQL and ClickHouse Cloud behaviour.
