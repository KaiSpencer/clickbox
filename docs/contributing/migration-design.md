# Migration design

[Project spec](project-spec.md) · [Architecture](architecture.md) · [User guide](../migrations.md)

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

`init` or `adopt` creates a stable project ID in the committed `migrations/.clickbox.json`. One ordered history covers related databases. Support native `CREATE DATABASE`, qualified references and the configured default database for unqualified names. Share optional typed `clickbox.config.ts` settings across the CLI, mapper and editor.

Developers can write migrations directly or maintain a desired schema in native SQL. Discover schema files recursively and order objects by dependency. File moves alone produce no DDL. Migration order, by contrast, is explicit. Use UTC timestamp directories and either a single `migration.sql` by default or numbered SQL files. Reject mixed layouts, duplicate prefixes and malformed entries before dispatch.

Each file can contain multiple statements. Identify a statement by migration, relative file path and ordinal. Preserve source ranges and submit the validated SQL bytes. Use ClickHouse-aware boundaries and reject ambiguous input before execution, especially inline data. Never split on raw semicolons.

A migration is the review unit. A statement is the execution and recovery unit. Example seed data uses ordinary INSERT statements in the fixture project. Never add sample data to a user's database by default.

Use SHA-256 over UTF-8 SQL with CRLF normalized to LF. Record the checksum scheme version. Also record a digest of each directory's ordered paths and checksums at first execution. Once started, the directory is immutable, including its remaining files. Fix an applied schema with a new migration.

## Adoption and ownership

1. `npx clickbox migrate adopt` previews selected databases and objects, resolves dependencies and writes native schema files plus a replayable baseline. It makes no target writes. Exclude system objects and ClickBox metadata. Review exported definitions for secrets and environment-specific settings before writing files.
2. On an existing target, `adopt --apply` checks the committed baseline against the selected live objects before recording it without executing baseline DDL. Block mismatches and incomplete inspection. Verify each environment independently. On an empty target, use normal migration application.
3. Include and exclude patterns limit scope. Widening a pattern cannot silently claim existing objects. Removing an object from scope never implies a drop. Block changes outside ownership, including a database drop that would remove unmanaged children.
4. Capture referenced external definitions as native SQL under `external/` for offline analysis. Refresh explicitly with `npx clickbox schema pull --external`. Report incompatible dependency changes and block affected operations. Never generate deployment DDL for external objects.

### Views that keep their own rows

A materialized view without a `TO` table keeps its rows in `.inner_id.<uuid of the view>`, and `DROP VIEW` deletes both. It has its own step kind, `storedView`, and its own engine in a snapshot, `StoredView`, so code that does not know it refuses it instead of treating it like a view that can be dropped and created again.

The definition of the view does not follow an `ALTER` of the internal table, so a snapshot takes the columns and the engine clauses from that table and the query from the view. `readSchema` is the only place that joins them, and it never returns the internal table. `MODIFY QUERY` with the same query makes ClickHouse read the columns of the internal table again without touching a part. It fails if the query returns a column that is gone.

Only the first migration may have the statement, and only if `migrate adopt` wrote it. `preflight` refuses to create it, so the baseline cannot be applied to another database yet.

`DROP VIEW` counts as destructive for such a view (`storedDrops`). The approval token has the UUIDs of the view and of its internal table, but not the number of rows, because every insert changes that. `stored-drops.ts` reads both again between the `started` event and the request. The journal records only the UUID of the view. The one of the table comes from the definition of the view, and is gone with it.

A view that is gone can be recorded as dropped only if `storedGone` finds neither the view nor its internal table, also not detached. A lost response, `schema accept --drop-view` and a statement that has nothing left to drop all use that proof. It cannot find an internal table that was renamed before the view was dropped, because nothing recorded its UUID. Clickbox deletes nothing in that case.

## Schema comparison and replay

Keep four inputs separate. Generate compares the desired schema with all committed migrations replayed in order. Drift detection compares live managed objects with the successfully applied prefix on that target. The journal alone cannot establish either comparison. Resolve interrupted attempts before treating a partial migration as drift.

Cache reconstructed states locally under ignored `.clickbox/`. Invalidate from the first changed migration and include external definitions, configuration, engine version and adapter version in cache identity. A cold replay must give the same answer. Never run operational backfills or arbitrary data writes during schema reconstruction.

Generate, adopt, reconcile and the desired schema create objects in one order, from `order.ts`: tables, then ordinary views, each after the views that it reads, then materialized views. Plans and approval tokens hash the SQL in that order, and adoption compares a saved baseline with it. Never move objects that Clickbox already accepts, not even a refreshable view behind the one in its `DEPENDS ON`.

ClickHouse freezes the columns and types of an ordinary view when it creates the view, and converts what the query returns to them without an error. After each migration that could leave a view behind, replay compares the frozen columns with those of the query. A migration is the unit, because a later statement in it can replace the view.

Generate has to write what replay would otherwise refuse. It drops a view first only if ClickHouse or replay would refuse a table change while the view exists, readers before what they read. All other views are replaced in creation order after the table changes. A view needs replacing if its definition differs, or if it reads a changed view by position. The column list stays out of the statement unless `schema/` declares it, because a rendered list would freeze the old types.

Adoption replays the baseline twice, with the column lists of the live views and without them. The first proves that the baseline matches the target. The second shows which views are older than their tables.

`DEFINER` and `SQL SECURITY` decide who can read the rows behind an ordinary view, and ClickHouse drops the clause from a replacement that leaves it out. So validation remembers the clause of every view name, also after `DROP VIEW`, and refuses a later `CREATE` without one. Local replay has no other users: it runs the view without the clause and puts the declared one back into the snapshot, where `INVOKER` is the same as no clause. A clause on the server that Clickbox cannot read stays in the text, so it never compares as equal. `ordinaryChanges` in `changes.ts` writes every statement for these views, for generate, push, restore, accept and revert, and writes `SQL SECURITY INVOKER` out if the view had something else.

Materialized views accepted these clauses before Clickbox looked at them, and one without `REFRESH` has no way to write that it has no clause. So a lost clause is named in the plan and never refused, or applied migrations would stop working. `declaredSecurity` in `catalog.ts` decides what a snapshot shows: the named user or `NONE`, nothing for an open `REFRESH` view, because the server always fills that in, and `CURRENT_USER` for an open clause without `REFRESH`, because a server can also have none there. The cache key of the local replay has to change whenever this rendering does. A definer with a host is the user `a@host`, which ClickHouse keeps beside `a`.

`CREATE OR REPLACE VIEW` deletes whatever has the name, including a table with rows. The planned UUID goes into the attempt, and the runner reads the name again between the `started` event and the request. ClickHouse has no conditional form, so a small race remains and the user docs say so. After a lost response, only a new UUID with the intended definition proves that the statement ran. The old UUID proves nothing without a recorded exception, so the attempt stays blocked and the statement is never sent again.

With dictionaries in `schema/`, generate needs one order for tables, dictionaries and views. A dictionary reads a table, and a default of another table can use the dictionary, so neither kind can come first as a whole. `creationOrder` and `aroundDictionaries` follow these uses, and leave the order alone if there is no dictionary, because approved plans contain it. A dictionary is dropped last, unless the table that it reads changes too. Replay of the candidate checks the result, so a missed use is an error and not a wrong migration. A file that is missing in `schema/` is refused, because a hand-written `CREATE DICTIONARY` never had one.

`DROP DICTIONARY` refuses if a default, a view or another table uses the dictionary. It does not interpret dictionaries that no migration created. Their query is text that can reach another dictionary through patterns, named collections, functions or programs, and four attempts to find every way each missed one or repeated part of a definition. The plan lists their names instead. The approval token includes the list with its UUIDs, and the runner compares it again right before the statement.

ClickHouse accepts every `CREATE OR REPLACE DICTIONARY` while something uses the dictionary, so replay compares the two definitions, with the types from the column list because the statement keeps an alias such as `INT`. Measured on 26.3, 26.8 and 26.12, for a dictionary that a default, a view and a materialized view use:

| New definition | Result |
| --- | --- |
| Without a used attribute | Inserts, both views and every `ALTER` of the table fail |
| Two key columns instead of one | Inserts and views fail, `ALTER` passes |
| Another key type, or `HASHED` to `COMPLEX_KEY_HASHED` | Works, ClickHouse converts the key |
| `String` attribute to `UInt64` (26.8 only) | A plain lookup is converted back. A function that needs a `String` fails, and so does a source value that does not convert |
| A source table that does not exist | Accepted. The next insert fails |
| A source table with a default that uses the dictionary | Refused, error 269 |
| The name of a table or a view | Refused, error 80, and the object stays |

Clickbox refuses every change of the key while something uses the dictionary, also those that work, because a converted key can find another row. In a simple layout ClickHouse always reads the key as `UInt64`, so its written type does not count there. The dictionary gets a new UUID and has to load again, so recovery follows ordinary views. A default that needs the rows loads the new dictionary at the next `ALTER`, so replay goes on ignoring it after a replacement. In generate, a changed dictionary goes last, unless something uses what it adds or its old source table changes. If it would have to go both before and after a table, generate refuses.

`schema restore` and `push` replace a dictionary where they drop and create a view. `CREATE OR REPLACE DICTIONARY` leaves a table with the name alone (error 80), so it is the safer form here, and the name always exists. Nothing changes a dictionary in place, so an unchanged UUID also proves an unchanged definition. The three commands use that: they take the UUIDs from the read of the definitions and compare them again before the token, the files and the journal. A definition that `shownDictionary` hides is refused, because the user could not see in the preview what a replacement deletes. The token has its UUID, and never its text.

Clickbox allows `dictGet` only with literal names, so that validation always knows which dictionaries a default or a view uses. ClickHouse itself refuses to drop a dictionary only for a default. ClickHouse runs a lookup during `CREATE` or `ALTER` if it can fold the key to a constant, and the value can then decide a type. It folds more than constants, such as `if(1, 1, id)` or a column with a constant default, and predicting that failed in several reviews. So replay asks the embedded engine: it runs the statements without seeds, and refuses a pending one after which a dictionary is no longer `NOT_LOADED`. A migration of which a part is applied cannot be edited, and a newer engine can fold more, so replay only remembers the dictionary there. Each later `ALTER` of that table loads it again, so replay stops checking that dictionary until it is dropped. `migrate check` does not know what is applied and warns. The engine is reused only for statements that are not refused, by the path that they have now. Without rows, no merge or mutation can load a dictionary in the background. Typed queries have no replay against a live server, so `unclearLookups` accepts a short list of keys there and makes the row type dynamic for all others. `lookup-cases.ts` holds statements on which replay and every supported server must agree. ClickHouse stores the database inside the string, as in `dictGet('app.countries', …)`, and `portable.ts` removes it there. Replay creates each dictionary as written, keeps that text, and puts an empty dictionary in its place, so that a seed never contacts a source.

Within a command, one chDB session replays the history once and continues when the expected schema only gains statements, so approval, preflight and the final check compare the live target with one expectation. The cache holds only that expected schema. Anything read from the target (definitions, identities, journal, mutations and grants) is read again at every step and never kept.

Preserve original engine arguments, cluster clauses and settings for comparison and deployment. A separate embedded adapter may map supported replicated engines to local equivalents or substitute fixture sources. Allow typed engine overrides that inherit columns and expressions. Report adaptations and unverified behavior. If the original semantics cannot be reconstructed, require an explicitly isolated compatible server for verification or block the affected diff. Never derive production changes solely from adapted DDL.

`replicated.ts` holds what is special about replicated tables. `openReplay` runs them in chDB without the `Replicated` prefix, and `withReplicated` gives the engine its name back in the snapshot, so generated SQL and comparisons with a server have the real one. `portable.ts` removes the default Keeper arguments that a server shows. The replay refuses other arguments, because no server would show the same definition. `adaptLocal` is only for offline analysis and still accepts them. `validateDeployment` refuses the statements that Clickbox does not deploy to such a table yet, and `openReplay` refuses one in `external/` with its own Keeper path.

`cluster.ts` holds what the commands do differently for these projects. `onCluster` puts it around them, and they use it through `ActiveCluster`. These are its rules, all tested on two servers in `e2e/replicas.test.ts`:

- **An answer to an `ALTER` proves nothing about the other replicas.** Each one applies it from its own queue, after the DDL log already calls it finished. So Clickbox compares the `metadata_version` and `mutation_pointer` of every replica with the values of the table. It reads those of the table after the DDL log shows that this statement is done. They only grow, so a replica that has reached them has the change, whoever else alters the table at the same time.
- **Each kind of statement has a named proof.** The table `proofs` lists every kind that Clickbox knows. For most of them, the DDL log is enough: a server marks an entry as finished once it has the change. The changes of columns, indexes, projections and `TTL` also need the comparison above, and those marked `mutation` their own mutation. `proofOf` gives a type change that rewrites values the same mark. The validation of the migrations decides which ones do, and without that every type change counts. A kind without a proof is refused, and the compiler asks for an entry for each new kind. Settings and comments do not move `metadata_version`, but they do not go through the queue of the table either. A two-server test compares the whole table with what each ClickHouse version does.
- **An attempt needs its own mutation.** `KILL MUTATION` removes the node in Keeper, and a later mutation then moves `mutation_pointer` past it on a replica that never did the work. So the attempt ID, and the query ID of `restore` and `push`, has the version of the table before the statement (`v4`). Each `ALTER` raises that version, and its mutation has the new one as `alter version`. It also ends with the UUID of the table, for every such `ALTER`, so that a new table with the same name proves nothing. Clickbox needs every mutation after `v4`, and looks again that they still exist after it has read the pointers. If one is missing, the log entry of the table says whether that `ALTER` had a mutation (`have_mutation`). ClickHouse removes those entries soon, and then `proofs` decides: without an entry, a kind marked `mutation` stays open. Nothing else is proof: after a kill on the server that runs the statement, the DDL log calls it finished everywhere, and the parts have the names of finished ones.
- **`MATERIALIZE` and `CLEAR PROJECTION` need any later mutation with the same command.** They change no definition, and running one twice gives the same result. So the attempt has the number of the last mutation in Keeper (`m4`, or `m-1` for none), and every replica must have reached all later ones with the same parsed command: at least one, for the same projection, without `IN PARTITION` and without another action. `MATERIALIZE` has no entry in the DDL log. The one of `CLEAR` is not required, or a cleaned log would block the attempt for good, but it counts if it shows that the statement can still run or was refused. After a kill, people run the statement by hand and resolve, so there is no `--repaired` for these.
- **A seed needs the answer or the query log, and then every replica must have fetched its parts.** An `INSERT` has no entry in the DDL log. An error proves nothing, except for a missing grant on the target, because a view can fail after the table has the rows. After a good answer, `complete` takes the number of the last entry in the log of each table that got rows (`filled` follows the managed views). A replica copies entries into its queue and moves its `log_pointer` in one Keeper transaction. So once the pointer is past that number, `complete` remembers the parts that the replica still has to fetch, and waits only for those. Inserts after that do not prolong it. One that was already queued then does. There is no quorum on the insert: it would leave the same uncertainty, and block other inserts.
- **A seed records `confirmed` before that wait, and `verified` after it.** `confirmed` means that ClickHouse finished the insert, by its answer or in the query log. It is a phase of its own, because an ordinary seed records `unknown` without any such proof, and a project can get its first replicated table later. Behind a load balancer, another server can answer the next query, and its view of Keeper can be too old to show the insert. Every server confirms a row of the history by writing to Keeper itself, so after the row each one also sees the insert. That is not enough if a server then opens a new Keeper session on a node that is behind. So the query that reads the end of the logs must also find the parts of that history row in Keeper. They were written after the insert, so a view of Keeper that shows them also shows the log entries of the insert. If they are missing, nothing is concluded. A row policy can hide entries of a list, so `listed` compares it with the size that Keeper gives for it. It counts only entries up to the last change (`pzxid`) that came with that size, so a new entry cannot make up for a hidden one. ClickHouse removes log entries that every replica has copied, also if a queue still has them. So an empty log does not mean that nothing is left, and the place of the replica that is the furthest is used instead, read in the same query, because another one could show an older state. A replica with `is_lost` moves its place before it has a queue, so it counts as late. The entries of its new queue have new names, so `complete` starts again when `is_lost` has changed. If the row is not confirmed by every replica, `apply` stops, does not write it again and does not wait. If the command dies during the wait, the next `apply` looks again. After a lost answer the history has only `unknown`. `resolve` writes `confirmed` once the query log shows the finished query, and then looks in the same way. So one rule covers both, and later any server can answer.
- **Some statements need rows that every replica must already have.** `ready` waits for them before the attempt: for the tables that views of a seed join, and for the tables that a backfill has filled, right before a migration with `requires`. Only a new row of the history can prove that, so `ready` writes `started` and `failed` with an ID that begins with `ready-`. The pair counts as a statement that was never sent, also in older versions, so nothing is open during the wait. No statement ever gets such an ID. If the command dies between the two rows, `resolve` can therefore write the second one.
- **A migration that waits for a backfill checks the job twice,** before and after that wait. The first answer can come from a server that still has an older definition of the tables. The rows cover views that are gone by now, because the job can have written through them.
- **`resolve --repaired` records what a person says.** It checks everything except the stored parts of the other replicas. Its `verified` row has the `table_ids` of the table, which no other row of such an attempt has, and `statedBy` finds it that way. Older versions read the row as the same UUID.
- **The DDL log decides after a lost answer.** An entry gets the node `try` with its creation, and ClickHouse replaces that with `committed` in one transaction. Without either, it never runs. Clickbox looks twice, because ClickHouse reads the list of nodes and their values separately. There must be exactly one entry with the attempt ID in the log of this database.
- **The attempt ID identifies the statement, not its text.** This is a decision, not an oversight. The ID is a new random UUID, and only Clickbox sends it, once, for one recorded statement. ClickHouse rewrites a logged `CREATE`: it adds a UUID, and to a view also columns and database names. A comparison that undoes this can accept a different view, and a strict one would make people resolve lost views on the one server that has the query in its log. So Clickbox compares only the kind and the name, as a check against mistakes. This gives up one case: the statement never reached the log, and somebody deliberately sent another one with its ID. `resolve` still compares the object, and `apply` compares the schema with the migrations at the end and at the start of the next run, so each of them stops. A test checks that ClickHouse itself never logs a second statement with the ID.
- **No entry proves nothing**, because old ones are removed, and their nodes before them. A matching schema does not help, because somebody else can have made the same change. Then `resolve` also accepts a finished query with the attempt ID and the exact statement in `system.query_log`, if the log shows that it ran with the settings of `cluster.ts`, which wait for all replicas. Otherwise the user can run the statement by hand with that ID, but only one that adds something. Right after sending, `apply` accepts it as a refusal only if the server itself answered with an error, the same server shows no entry, and `max_log_ptr` has not moved. That value comes from Keeper on every read. An account without the grant for `system.zookeeper` cannot see the entry, but it can run everything except an `ALTER`. For it, the error and the unchanged value are enough. This is a decision: an entry counts only once it is committed, and every commit moves the value. Without it, a missing grant or a mistake in a view would block the attempt for good, because such a refusal leaves no entry. If the account has the grant and the log cannot be read, or if anybody's statement moved the value, the outcome stays unknown.
- **Every journal write needs all replicas** (`insert_quorum`). A later read on any server then shows it. The number comes from the journal's database right before each write, together with the check of all replicas. After an error, the row can still exist, so nothing is written again.
- **Every read of the history shows that it is whole.** A new replica of the journal can answer before it has fetched the older rows. `select_sequential_consistency` misses that if the rows were written while the journal had one replica. So the same query also checks that this server has nothing left to fetch. The journal must also have every replica of the target database, because with another path in Keeper a server would have a history of its own.
- **A view reads only rows that all servers have.** It runs on the server that gets the insert, so an insert through a replica outside the database never reaches it. `checkSources` compares `total_replicas` of each replicated table that a view reads, managed or external, with the replicas of the database. A higher number is such an outside replica, a lower one means that servers have different paths in Keeper. A plain external table is allowed only as the source of a view without `REFRESH`, because each server runs the view for its own rows. `storedSources` tells the two uses apart. If the query uses the source again, or a name from `WITH` on the way to it, the source counts as stored. A view with `REFRESH` would be right with an outside replica, but one rule is simpler. Nothing notices a replica that joins later, except the warning of `migrate plan`.
- **A replicated table in `external/` makes the project a replicated one**, with the shared journal and all checks, because its views write to every server.
- **`adopt --apply` and `accept` record only what every replica has.** They read definitions from one server, which can lag behind with an `ALTER` although it has run the whole DDL log. `hold` checks before the read that every replica has reached the numbers of each table, and again right before each write that neither these numbers nor the end of the DDL log have moved. A setting or a comment does not move the numbers of a table, but every statement moves the log. They have no mutation of their own, so an earlier one that somebody killed goes unnoticed. The docs say so.
- **`restore` and `push` use the same checks without a journal.** They make their own statements, so `extend` adds these to what the project knows about its tables and views. Each statement gets a random query ID, and `outcome` looks for it like `apply` does. Unless every replica has the change, the command stops, sends nothing again and says how many statements ran on every server. The approval covers the replicas, because the preview may have seen other ones than the run.
- **Equal `adopted` rows count as one.** After an append without an answer, a second `adopt --apply` reads the history, and can record the baseline again before the first row arrives. `withoutCopies` drops a later row only if path, digest and `table_ids` are all equal. Anything else is still a divergent history. `recordedIdentities` applies `adopted` rows before all others, so a late one never brings back an identity that `accept` replaced. This holds for every project, not only for replicated ones. Versions before this rule stop at such a history with `DivergentHistory`.
- **`apply` finishes only attempts with the phase `unknown` or `confirmed`.** One that is only `started` can belong to a run that still works on it.

### Hidden values

A definition that comes from ClickHouse, live or embedded, can have `[HIDDEN]` where the user wrote a key or a password. Comparing two such definitions is fine, but nothing made from one may be written, or sent as a change. The checks of types may still `DESCRIBE` such a query on the server: that stores nothing. The text could change a type only where a constant expression chooses the type by such a value, such as `toFixedString(s, if(HMAC('md5', 'x', 'a') = HMAC('md5', 'x', 'b'), 16, 32))`. Replay has the same problem there. `hidden.ts` finds the text, and these places stop:

- `verifiedChanges`, for every planned statement of generate, revert, accept, push, restore and a change in place in `clickbox dev`
- `createMigration`, for every generated migration. This is the second line for a new command.
- `inspect` in `adopt.ts`, because adopt and pull write their files themselves

SQL from the user's files is never checked, only named in a warning, because the text can be theirs. `backfill.json` can hold it too. Those definitions are only compared and never run.

`clickbox dev` runs a new materialized view as the user wrote it, so it has the real key. `shownStatement` prints a statement without its literals, numbers and comments. The error texts of ClickHouse need nothing, because it hides keys there itself. Use it for every message there that names one.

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

What a kind of statement creates is decided once, in `objects.ts`. Ask `creates` or `createdBy` instead of listing kinds, and `objectOf` for the engine name in a snapshot. A list that misses a new kind compiles, and the check then skips it without saying so.

## Plan before writing

1. Load the entire source and journal. A missing journal on a new target means empty history. Permission or connection failures must never be interpreted as empty history.
2. Require completed migrations to form an exact prefix. Block missing, edited, renamed or reordered history, including an earlier timestamp introduced by another branch. The only acceptable incomplete directory is the next one with a verified completed statement prefix.
3. Report completed and pending statements, known failures and unresolved attempts. Status and plan are read-only. A fresh plan must not create the journal.
4. Bind a plan to the target, source digest and journal revision. Before apply, re-read and reject stale plans. Apply the validated bytes. Create the journal on first apply and treat an empty plan as a no-op.

Reject invalid source and dependency cycles before writing. At a runtime failure or unmet prerequisite, stop in order and report completed work, the blocker and the next safe action.

## Execution and recovery

Use a configurable append-only journal defaulting to `clickbox.migrations`. Scope reads and writes by project ID. Each event includes format version, migration and statement identity, digests, attempt ID, ClickHouse query ID, phase and timestamp. Record duration and a sanitized error code when available. Resolve attempts by identity and explicit transitions. Do not rely on timestamp order or background table merges for uniqueness.

| Observed state | Runner action |
| --- | --- |
| No attempt | Append a started event and wait for acknowledgment before submitting SQL |
| Started, server acknowledges completion | Append succeeded and wait for acknowledgment before advancing |
| Proven rejection before execution | Record failed, stop and report the reason |
| Timeout, interruption, lost response or possible partial write | Record unknown if possible and stop |
| Started without a terminal event | Treat as unknown on the next run, including a crash after SQL success |
| Succeeded with matching history | Skip that statement |
| Conflicting events or changed digests | Block execution |

A failed journal write before dispatch means no SQL is sent. A failed journal write after dispatch leaves the attempt unresolved. Never infer that an INSERT was harmless from a transport failure or a query ID. Never retry a write automatically. Clickbox waits for each statement to end before it sends the next one.

`MATERIALIZE PROJECTION` and `CLEAR PROJECTION` change no definition, so comparing schemas proves nothing. `MATERIALIZE` waits by `mutations_sync` and `CLEAR` by `alter_sync`. Clickbox always sends `1`, and refuses `2`, so the mutation on the connected server is the only thing to follow. The attempt ID holds the number of the last mutation of the table before the statement. A finished mutation with the same command and a higher number is the proof, or a `QueryFinish` record in the query log. The query log is read before `system.mutations`, so a mutation that ends in between is not missed. A failed or killed mutation is recorded as failed only when no unfinished one is left, so the next explicit `apply` sends a new attempt. Both statements are safe to run twice.

The [recovery guide](../recovery.md) shows how to settle an unresolved attempt.

Only one migrator may run per target. Serialize calls within a runner and require external serialization across processes. Stale-plan detection does not provide a distributed lock. Do not advertise concurrent deployment support.

Two cases are still made safe, because a mistake there loses or duplicates rows without an error: two processes that apply the same `EXCHANGE TABLES`, and a swap or a second run that overlaps a backfill. Each process appends its started event, waits for the acknowledgment and only then reads what the others wrote. Of two processes, the one that appends later therefore sees the other. A process that stops records `failed`, which only it can do, because it owns the attempt and has sent nothing. If a read fails, it sends nothing. If recording `failed` fails, the attempt stays unresolved.

### Why a backfill cannot write after a swap

A backfill inserts by table name, so after a swap its rows would go to the wrong table. Every insert follows these steps:

1. Append `started` for the batch.
2. Read this job's rows for the batch, for `verified` and for `closed` (`checkOtherRuns`). Stop if another run has an attempt for the batch, or if the job is verified or closed. Only [the copy of a rebuild](#copies-that-were-given-up) can be closed.
3. Before the first insert of the process, read the migration journal (`checkMigrations`). Stop if it has an attempt that was not there when the process began.
4. Insert, then append `succeeded`.

A swap appends its own `started`, then reads the migration journal (`soleAttempt`), then the whole backfill journal (`checkUnfinished`), and only then sends `EXCHANGE TABLES`. It continues only if every job in that journal is finished: a `verified` or `reverified` row, exactly one acknowledged attempt per batch, and nothing open. A copy that was given up needs a `closed` row and nothing open.

Take any insert and any swap that is sent, and compare the insert's `started` row with the swap's read of the backfill journal:

- **The row was there.** The job was finished, so this attempt was either acknowledged, and the insert ended before the swap, or `failed`, and it was never sent or wrote nothing. An open attempt stops the swap, however long the process stalls between steps 1 and 4.
- **The row came later, and the job had other rows.** The job was finished, so its `verified` row was there before this `started` row. Step 2 sees it and stops.
- **The row came later, and the job had no rows.** This is then the first attempt of the job, so also the first of its process, and step 3 runs. The swap's `started` row is older than this row, so step 3 sees it. If it was already there when the process began, then either the swap was open and the process refused to begin, or the swap was over and the process read the tables after it.

With several workers, step 3 runs for every batch until one has passed it. A batch that skips it therefore started its insert after a row of the job was there with no swap in sight. A later swap finds that row and the first two cases apply.

Two runs of one job with the same job files cannot both insert a batch either. Both append `started` before they read, so the later one sees the earlier one, unless that one is `failed` and wrote nothing. Both can stop. The next run then continues, because neither attempt counts. Workers of one process never share a batch, so they do not stop each other.

This compares batches by their path. If somebody deletes the job and creates it again with other ranges while an old run is stalled, the old run can write the same rows under the path of another batch. The job is then `blocked`, because its rows have two digests, but the rows are there twice. End every run of a job before you delete its files.

The other rows of a job do not insert anything:

| Row | Why it cannot hide an insert |
| --- | --- |
| `verified` | A run writes it after it has seen every batch acknowledged. If another attempt is open or acknowledged for any batch, the job is not finished, whatever this row says. Two runs can both write it. They count if both have the digest of the job. |
| `reverified` and a check of one batch | They only read, so two runs can both write one. The job must still have one acknowledged attempt and a passed check for every batch. A job whose schema changed before it was verified has no `verified` row, but then `checkOtherRuns` still stops every insert, because each batch has an attempt. |
| `succeeded` from `backfill resolve` | It needs proof from the query log that this insert has ended. |
| `failed` after an insert was sent | It needs an answer from the server that proves that nothing was written. |
| Pause and resume requests | They are not part of the state of a job. |

The argument relies on three things:

- **An acknowledged append is visible to every later read.** On one server this holds, because the journals are `MergeTree` tables and ClickHouse never queues an append. `async_insert = 0` is not enough for that, because a table or the `merge_tree` section of the server can turn queueing on. So every write also sends `async_insert_max_data_size = 0`, and ClickHouse writes more data than that at once. A queued row would also get its `database_name` from another session, and no command would find it. `wait_for_async_insert = 1` is there in case a later version queues it anyway. Journal reads set `select_sequential_consistency = 1`. That is enough on ClickHouse Cloud, where swaps are not supported anyway. A `ReplicatedMergeTree` journal needs quorum inserts for the same guarantee. Clickbox uses them in projects with replicated tables. In others, every process must connect to the same server.
- **Every process has these checks.** An older version does not look for the others.
- **The journal shows the job.** A project with another ID has rows of its own that nobody else reads. A job without files in the checkout is left to the approval, so the user must know that it is not running.

It covers only `EXCHANGE TABLES`. A rename or drop does not look for running backfills.

### Rebuilds

A rebuild gives a table another sorting or partition key. It is one migration with exactly four statements: create `t_new`, copy `t` into it, swap the names, and rename the old table. If the rebuild changes the type of a column, no managed view may read the table during the swap, because views keep the types that they were created with. Drop such a view in an earlier migration and create it again in a later one. `clickbox rebuild create` writes the migration from `schema/`, and the [guide](../rebuilds.md) has the steps.

`rebuild create` compares the two definitions of the table and allows only a change of the keys, the settings and integer types. Anything else would hide in a long `CREATE TABLE`, so it is named and refused. It then replays the migration and compares every object with `schema/`. With a connection, it runs the checks of `migrate plan` and the ones before the copy that do not need the new table.

**The rehearsal.** `create` and the `apply` that waits for the copy read the rows and compute what an insert into the new table computes (`rehearsal.ts`): keys, `CHECK` constraints, index expressions and projections, as the definition lists them. It is a help and can miss things, so no text may promise more. The guide lists what it is known to miss. What matters is that a copy that stops loses no rows and leaves the old table in use.

One statement reads the old table twice, because the last comparison of the copy reads both tables in one statement and row limits count both. `ignore()` keeps the optimizer from leaving an expression out, and an `ORDER BY` of a projection becomes a selected value for the same reason. What cannot be computed outside of a table is named in the message. Limits on bytes and columns are refused at any size (`checkLimits`), because the bytes of the new table depend on how ClickHouse stores it, and each estimate missed a case. Do not bring an estimate back. An `EXPLAIN` with the real condition of the longest batch tests limits on the size of a statement.

The old table stays in the history but not in `schema/`. So every comparison with `schema/` adds the tables that rebuilds have kept (`withKept`), until a migration drops, renames or swaps one.

`migrate apply` never sends the `INSERT … SELECT`. If the old table has rows, it stops there, and `clickbox rebuild run` copies them in batches. The user pauses writes from the start of the copy until the swap has succeeded.

The copy is a job in the backfill journal with the name `rebuild:<migration>:<UUID of the new table>`. The names of backfills have no colon, so none can clash. The journal must record that UUID, so `migrate apply` creates no table for a rebuild in a journal without a `table_ids` column. Its batches use the same rows and the same checks as a version 2 backfill, so the argument above holds for it. The files of the job are its migration. If the migration has another name, the history no longer matches it, and no second copy starts.

The last part of the digest describes what the old table stores: the highest block number of each partition and the last mutation. Any insert, mutation, lightweight update or dropped partition changes it, and a merge does not. Clickbox compares it on every run, before the job is verified, right before the swap and after it. The `verified` row also holds this description of the new table, read before the last comparison. The swap stops if it has changed. This finds most writes during a pause. It is not proof:

- An insert that ends after the last check goes to the old table and is not copied. Clickbox reports it only if it was there when `migrate apply` looked right after the rename, or `migrate resolve` after it proved the rename. If the process ends between the rename and that look, nobody looks again.
- A row policy hides rows from the copy and from its check. No copy starts with one. Before a copy is verified and again right before the swap, Clickbox compares the number of rows that it can read with the number that the table has, so it also finds a policy that came later. It looks on both sides of each comparison, and in the same way on both sides of each read of a journal. A policy that comes and goes twice within one such check stays unnoticed. Parts that a user may not see are found in the same way, by the number of rows. Mutations that a row policy on `system.mutations` hides are not found.
- Dropping one part of several in a partition leaves the highest block number as it was. The swap also compares the number of rows, but a drop during the copy can go unnoticed.
- The check for running inserts before the copy sees only the queries that the user may see, and only those that name the table. An insert from another database counts if it also names this database. An insert through a view is found once it has ended.

#### Copies that were given up

`clickbox rebuild restart` drops an unfinished copy and creates an empty table for the next one:

1. Append `closed` to the job, then `started` for this restart (`<job>/restart`).
2. Read both journals. Stop if another restart of this rebuild has no end, if a migration ran or started since this command began, if the swap is not pending, or if an insert of the job is open that is not bound to its table (see below).
3. Check that `t_new` still has the UUID in the job name and holds what the user approved. Rename it to `t_new_drop_<random>`, check the UUID again under that name, then drop it.
4. Create the table again and record its UUID as an `identity` row of the `CREATE TABLE`.
5. Append `succeeded` for this restart. If it stopped earlier and every statement had an answer from the server, append `failed`.

The next copy has another UUID and is another job. `closed` is final, also when the command stops after it. A later `restart` continues from what it finds: the old table, the renamed one, no table, or an empty table with the definition from the migration.

**A restart without an end stops everything.** Its rename, drop, create or `identity` row can still arrive, and nothing on the server can prove that it will not. So no other restart, copy or swap of this rebuild goes on. A run looks for such a restart again before each batch, because its table can be newer than what it read first. Two restarts that start together both append `started` before they read, so at least one of them stops. `rebuild resolve` records the end only after the user has confirmed that no such command runs any more. That confirmation can be wrong, which is why the steps above also check UUIDs.

**No insert of the old copy can write to the new table.** Each insert of a copy is bound to its table: its condition calls `throwIf` unless `t_new` has the UUID that the copy began with. ClickHouse picks the target of an insert before it starts to evaluate that condition. If the UUID is right, the target was the old table, because `t_new` had no other table before that one. This assumes that nobody gives the name to another table by hand and then renames the old copy back, while an insert is on its way. That insert could write to the other table. If the server picked the new table, the UUID is wrong and the insert fails before it writes. `e2e/insert-target.e2e.test.ts` proves the order on each supported version, with the settings that could change it. If that test fails on a new version, `restart` must refuse open inserts again. The condition also fails if the account cannot see the table, and ClickHouse checks it even if the source has no rows.

So `restart` does not need to know how a bound insert ended. It says that the outcome is unknown, asks for approval and leaves the insert open in the journal, because nobody knows more. If the read in step 2 shows an open insert that the approval did not name, `restart` stops before the drop. Such an insert does not stop another swap either. Its attempt ends in `:bound`.

Version 0.9.0 and older sent inserts without the condition. For these the journal must prove it, as follows. `checkOtherRuns` also looks for `closed`. Take any insert of the old job and compare its `started` row with the read in step 2. If the row was there, the insert was either acknowledged, so it had ended, or it was open, and `restart` stopped before the drop. If the row came later, `closed` was there before it, so the insert was not sent. `rebuild resolve` settles an open insert only with proof from the query log that it has ended. The ID of an attempt holds a hash of its statement, so neither the success nor the error of another query with that ID proves anything. For a closed copy an error is proof enough, and it records `failed`. The table can then have a part of that batch, which does not matter, because nobody uses it again. A copy that is not closed cannot continue after such an error.

A run that has just checked everything can be overtaken by a restart. So each command reads the journal once more before it says that a copy is verified, and reports an error if the copy is closed.

The digest of a copy leaves out the condition and all settings that came after 0.9.0. So a copy that 0.9.0 has started can continue.

The argument about the journal and the one about restarts need complete journals. The settings of a ClickHouse user can cut a result short, hide rows or answer from a cache, all without an error. So every read sends safe values with its request (`readSettings` in `packages/core/src/read-settings.ts`), and stops if the server does not allow that. Each new connection asks once with `SELECT 1`, because a caller could reword the error of its own read and hide which setting was refused. They replace those of the user, the profile and `CLICKBOX_URL`, but not a `SETTINGS` clause in the query. They must be sent even where they equal the default, because ClickHouse shows `limit` as 0 inside every query, so nothing can ask for its value. ClickHouse accepts a locked setting if its value stays the same. ClickHouse 26.8 and later refuse `limit = 0` while the user has a `page`. Then the read is sent again with `page = 0`, because older servers do not know that setting.

Statements that write keep the settings of the user, except in every `rebuild` command, in backfills, and in every `migrate plan` and `migrate apply` with a pending swap or rebuild (`safely`). These also turn off four settings whose safe value is not the default, or stop if the server does not allow that.

`filter` of a user cannot be cleared over HTTP, so the row with the history also has its value, and any command that reads the history stops if there is one. No row means that a filter has removed it, never that the history is empty. `check --live`, `check --compare live`, `explain`, `schema pull --external`, `migrate adopt` without `--apply` and live analysis in the editor do not read the history, so they do not notice a `filter`. One in `CLICKBOX_URL` is left out of every read. A row policy can hide only the `closed` rows, which nobody notices before there is one. So each batch of a copy also compares the number of rows it can read with the number that the table has. The two must be equal (`ExactJournals`), because new rows could otherwise make up for a hidden one.

**No swap can use a table that is being dropped.** The swap of this migration needs a verified copy without a `closed` row. It appends its own `started` row before it reads the job. If it read the job before `closed` was there, its `started` row is older than `closed`, so step 2 sees it and stops. Otherwise it sees `closed` and is not sent. A whole restart and a new copy can also fit between the approval and the `started` row. So after that row, the swap compares the UUIDs of both tables with the approved ones again.

A copy with only `failed` attempts sent nothing and does not count as unfinished. Otherwise it could stop every later swap: if the old table is emptied, the migration ends without a copy, and no command would finish that job.

**Any other swap** counts a closed copy as finished only if every open insert in it is bound. `checkUnfinished` looks for open inserts itself, because the `closed` row alone does not show that they have ended.

**A late statement cannot drop another table.** ClickHouse drops by name, and `DROP TABLE t UUID '…'` ignores the UUID. If `restart` stalled between its check and the drop, `t_new` could by then be the next copy, or a table with live rows after another migration. So it renames the table first. Each process uses a name of its own and sends that rename once, so only one table can ever get the name. The process drops it after it has seen the right UUID there. If it ends before the drop, the next `restart` finds the table by its UUID.

A late rename can still move another table away from `t_new`. No rows are lost, and `restart` says how to rename it back.

`t_new` must be created by the rebuild itself. With `IF NOT EXISTS` it could be a table that was there before, and `restart` would drop its rows. After a `CREATE TABLE` with an unknown outcome, `migrate resolve` finds a table with the right definition, which can also be somebody else's. It does not take that table if the query log shows that the server refused the statement, and never one that has rows. Without the log it can take an empty table of somebody else. Rows that arrive there later stop the copy, and `restart` shows them before it asks for approval. `migrate apply` and `restart` also record the UUID only of an empty table with that definition, because somebody can put another table in its place right after the `CREATE TABLE`. One query reads the UUID and the number of rows, and the UUID must be the one that came with the compared definition.

#### Rebuilds and backfills together

No backfill can use `t_new` until the migration of the rebuild is applied, because `restart` would drop its rows. No other table may have had the name before either, only the new table of an earlier rebuild. That table can still have the name if `migrate apply` stopped before its rename, so `t_new` is not read as the copy until the `CREATE TABLE` of this rebuild is applied. Otherwise a backfill that stalled before a rename could write to the new table, or read it as if it were its source.

`rebuild run` does not start while another job is unfinished, because the swap would wait for it. It looks before it asks the user to pause writes, and again after that. For jobs without files in the checkout, it asks for an approval. A copy that has sent nothing, also one whose first batch was refused, does the same check on every run. A backfill that has sent nothing does not start while a copy is unfinished. A copy with only refused batches does not count as unfinished here. Any job that has sent a batch can continue. So they never wait for each other: a copy waits only before its first batch, and then no backfill waits for it.

A backfill and a rebuild that start at the same moment can miss each other. That costs only time, because the swap still checks both. There is no further handshake for it.

## Design influences and future work

[Drizzle](https://orm.drizzle.team/docs/upgrade-v1) informed the directory layout, [Kysely](https://github.com/kysely-org/kysely/blob/master/src/migration/migrator.ts) the source boundary and ordering checks, and [Reylo](https://reylo.dev/docs/migrate/cli) the separation of reviewable history and deployment. Clickbox owns its planner and execution semantics.

Distributed locking, automatic rollback and general history repair remain out of scope. Review the source and journal formats before any production compatibility commitment.

[Managed backfills](../backfills.md) are a first-class feature with a separate execution lifecycle. Migration planning will surface historical data concerns for incremental materialized views. Applying a generated schema migration will never automatically launch a backfill.
