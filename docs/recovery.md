# Recover from failures

When a migration fails, Clickbox stops and records what it knows. It never retries a statement when it can't tell whether the server ran it. This page helps you find out what happened and continue safely.

## Recover from a failed migration

Clickbox never retries a statement whose outcome is unknown. Use `npx clickbox migrate status --json` to inspect a blocked attempt.

| Situation | What happens | What to do |
| --- | --- | --- |
| The server rejects a statement for missing permissions | The attempt is recorded as failed | Grant the permission and run `migrate apply` again with the same files. Earlier acknowledged statements are skipped. |
| A migration is rejected before any statement succeeds | Nothing has run yet | Edit the migration and apply again. After the first statement succeeds, the migration can no longer be edited. |
| A DDL statement's response is lost | The attempt is uncertain and blocks further runs | Run `npx clickbox migrate resolve <attempt-id>` with the ID exactly as the error prints it. It records the statement only when the live schema proves the expected transition. |
| The connection drops during a column type rewrite | `apply` [waits for the server to finish](#long-running-statements), then continues | Nothing, unless the rewrite fails or you stop the CLI. Then use `migrate resolve` as above. |
| The response to `DROP COLUMN`, `RENAME COLUMN`, `DROP INDEX` or `DROP PROJECTION` is lost | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>`. It records the statement when the definition has changed and ClickHouse has [deleted the old files](#a-stopped-cleanup). Until then, it says what is left. |
| An `INSERT`'s response is lost | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>` after the query log flushes. A single matching `QueryFinish` on the executing replica proves the seed completed. It proves nothing for an insert that ClickHouse queued and that did not wait, which Clickbox 0.9.0 and older could send, or if the log has neither the settings nor the counters that show this (`log_query_settings`, `log_profile_events`). Missing, inaccessible or conflicting records leave it blocked. |
| The server rejects a `CREATE` that passed the offline check, for example on an older version | The attempt is recorded as failed when the server returned an exception, the object is absent and the query has ended | Correct the migration or the target and run `migrate apply` again. If an earlier statement in the same migration already ran, its files can no longer change, so correct the target instead. |
| The server rejects `MODIFY SETTING` because it does not know a setting, or cannot change it | The attempt is recorded as failed, because ClickHouse checks settings before it changes the table | As above. |
| The response to `DROP VIEW` is lost, for a view that [replaces its table](migration-reference.md#views-that-replace-their-table) | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>`. It records the statement when the view is gone and the query has ended. This needs `SELECT` on `system.processes`, or on `system.query_log` after the log flushes. |
| The response to `DROP VIEW` is lost, for a view that [keeps its own rows](existing-database.md#drop-a-view-that-keeps-its-own-rows) | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>`. It records the statement when the view and its internal table are both gone. This needs `SHOW TABLES` on the database and `SELECT` on `system.detached_tables`. |
| The response to `EXCHANGE TABLES` is lost | The attempt stays blocked | See [recover from a lost table swap](#recover-from-a-lost-table-swap). Do not run the statement again before you check, because a second swap undoes the first. |
| The response to `CREATE OR REPLACE VIEW` or `CREATE OR REPLACE DICTIONARY` is lost | The attempt stays blocked | See [recover from a lost view replacement](#recover-from-a-lost-view-replacement). |
| A rejected `CREATE` left an uncertain attempt | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>` with the original files after the query log flushes. It records the rejection when `system.query_log` holds the exception and the object is absent. |
| The response to `MATERIALIZE PROJECTION` or `CLEAR PROJECTION` is lost | `apply` watches the mutation and continues when it is done | If the attempt stays blocked, see [projections of stored rows](#projections-of-stored-rows). |
| The response to `CREATE DICTIONARY` or `DROP DICTIONARY` is lost | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>`. It records the statement when the target has the dictionary with the same definition, or no longer has it. |
| The server does not let your account change a setting that Clickbox needs | Nothing was sent | The error names the setting. Allow it for this account, or use another one. |
| Other server errors and interrupted writes | The attempt stays blocked | Inspect the target before continuing. |

A DROP refused by the table size guard is recorded as failed. Review the guard and plan again. If the journal loses the acknowledgement for a start record, the same process can mark that attempt failed after reading it back, before dispatching SQL. An interrupted process cannot make that guarantee. An empty query log never authorizes a retry.

Proving that a rejected `CREATE` left nothing behind needs `SHOW TABLES` on the target and read access to `system.processes`. `migrate resolve` also reads `system.query_log`. If an object with that name exists, including one that `IF NOT EXISTS` would have kept, the attempt stays blocked until you rename or remove it. ClickHouse Cloud and `Replicated` databases apply DDL across replicas, so one replica cannot prove absence and the attempt stays blocked there. With [replicated tables](#replicated-tables), Clickbox reads the proof from Keeper instead.

## Replicated tables

This is about [replicated tables](migration-reference.md#replicated-tables) on your own servers. ClickHouse writes each statement for a `Replicated` database to a log in Keeper, with the ID of the attempt. `migrate apply` reads that log if an answer is lost, and `migrate resolve <attempt-id>` does the same later. Both need `SELECT` on `system.zookeeper`. Neither sends the statement again.

| What Keeper shows | What happens | What to do |
| --- | --- | --- |
| Every replica ran the statement and has the change | Recorded as done | Run `migrate apply` for the rest. |
| ClickHouse accepted it, but a replica still lacks the change | The attempt stays open, and no later statement is sent | Look at `system.replication_queue` and `system.mutations` on the replica that the message names. Once it has caught up, run `migrate apply` again. |
| ClickHouse accepted it, but the mutation that changes the stored parts is gone | The attempt stays open, also after later mutations have finished | See [a stopped change](#a-stopped-change-of-a-replicated-table). |
| A replica failed to run it | The attempt stays open | Read the error in the message. Repair the replica, then resolve again. |
| The server that received it can still run it | The attempt stays open | Resolve again later. After a crash, this can take half a minute. |
| ClickHouse did not run it, and never will | Recorded as failed | Correct the cause and run `migrate apply` again. |
| Nothing | The attempt stays blocked, also if the change is there, because somebody else can have made it | See below. |

A log without an entry does not prove that the request never arrived. It can still be on its way, or ClickHouse has removed the entry, because it keeps only the latest ones (`logs_to_keep`, 1,000 by default).

1. Run `migrate resolve` on each server. The server that got the request can still have it in `system.query_log`, after the log flushes. A finished query with this ID and this exact statement proves that it ran. This needs `SELECT` on `system.query_log`. The log must also show the settings of the query, so it proves nothing with `log_query_settings = 0`.
2. If no server has a record, look at the schema. **If the change is there, leave the attempt blocked and do not undo it.** Somebody else can have made it, or the request itself, and undoing it could delete rows that arrived since.
3. **If the statement removes, renames or replaces something, leave the attempt blocked**, unless you can show that the object is still the original one and that nothing in it is newer than the attempt. This is about `DROP`, `RENAME`, `CREATE OR REPLACE`, and `ALTER` with `DROP`, `RENAME` or `MODIFY`. The statement can have run already, and somebody can have created something new with the same name since. Running it again would delete that.
4. If the statement only adds something that is not there, such as a table or a column, first rule out that the request can still arrive:
   1. Make sure that the CLI process has ended.
   2. Restart every proxy or load balancer between the CLI and ClickHouse, or have its operator confirm that it no longer holds the request and does not send it again.
   3. Restart ClickHouse on **every server that could have received the request**, one after the other. With a load balancer, that is each server behind it. A restart deletes the rows of every `Memory` table on that server, so if you cannot lose those, stop here and leave the attempt blocked.
   4. Once all servers are back, repeat steps 1 and 2. The request can have run in the meantime. If `migrate resolve` records an outcome, or the change is there now, do not run the statement.

   Then run the exact statement from the migration yourself once, with the attempt ID as its query ID, and resolve the attempt again. If you cannot do all of this, leave the attempt blocked.

```sh
clickhouse-client --database my_db --query_id '<attempt-id>' --query 'ALTER TABLE events ADD COLUMN note String'
```

If a journal write is not confirmed by every replica, Clickbox stops and does not repeat it, because the row can still be there. Repair the replica, then check `migrate status`.

If the ID of the attempt begins with `ready-`, Clickbox only waited for the replicas and sent nothing. Run `migrate resolve <attempt-id>` on any server, then `migrate apply`.

### An `INSERT` in a project with replicated tables

An `INSERT` is not in that log.

**If the message says "ClickHouse accepted this INSERT",** the rows are written, and only the check that every replica has them is open. `migrate status` says so too, unless Clickbox could not write that to the history. Then it calls the outcome unknown. Do not insert the rows again. Repair the replica that the message names, then run `migrate resolve <attempt-id>` or `migrate apply`, on any server. If the message says that Clickbox could not confirm this in the history, make sure that all replicas are online and run `migrate resolve <attempt-id>` on the server that ran the `INSERT`.

**Otherwise the outcome is unknown.** If the answer was lost, or ClickHouse returned an error, Clickbox does not know which rows were written. A view can fail after the table already has its rows.

1. Wait until the query log flushes, then run `migrate resolve <attempt-id>` on **each** server. Only the one that ran the `INSERT` can prove it, with a finished query in `system.query_log`. Clickbox then checks in Keeper that every replica has the rows, and records the attempt. This needs `SELECT` on `system.query_log` and `system.zookeeper`. If a replica still lacks some, repair it and resolve again. Any server can do that, because the history now has the proof.
2. If no server has a record, look for the rows, also in the tables that views write to. **If any of them are there, leave the attempt blocked and do not insert them again.**
3. **If rows can merge or disappear, leave the attempt blocked, although you find none.** This is so if the table, or one that a view writes to, uses an engine such as `ReplicatedSummingMergeTree`, `ReplicatedReplacingMergeTree` or `ReplicatedAggregatingMergeTree`, if it has a `TTL`, or if somebody can have deleted rows or partitions since. The rows of the `INSERT` can then be part of others, and a second one would count them twice. The next step is only for tables with `ReplicatedMergeTree` or its plain form, which keep every row as it was written.
4. If none are there, first rule out that the request can still arrive, with steps 4.1 to 4.3 of the list before this section. The request can have run in the meantime. So once all servers are back, resolve again on each server, and look for the rows again on every replica, also in the tables that views write to. If any of them are there now, leave the attempt blocked. If not, insert the rows yourself once, on any server, with the attempt ID as the query ID and the exact statement of the migration:

   ```sh
   clickhouse-client --database my_db --query_id '<attempt-id>' --async_insert 0 --async_insert_max_data_size 0 --wait_for_async_insert 1 --deduplicate_insert disable --materialized_views_ignore_errors 0 --insert_quorum 0 --query "INSERT INTO events VALUES (1, 'a')"
   ```

   Resolve the attempt on that server, after its query log flushes.

If ClickHouse returned an error and part of the rows are there, `migrate resolve` cannot settle the attempt. This is the same without replicated tables.

### A stopped change of a replicated table

`DROP COLUMN`, `RENAME COLUMN`, `DROP INDEX`, `DROP PROJECTION`, a new `TTL` and a new column type change the definition first. A mutation then changes the stored parts on every replica. `KILL MUTATION` removes that mutation for all of them. A replica that had not finished keeps its old parts, and nothing in Keeper shows this later. So Clickbox leaves the attempt open and sends no later statement. **Do not send the statement again.**

**Look for renamed columns first, whatever your statement was. `OPTIMIZE TABLE` deletes values that are still stored under an old name, and every ordinary merge does the same.** If your statement was a `RENAME COLUMN`, or if somebody can have stopped one on this table before, run `SYSTEM STOP MERGES t` on every server now. A restart starts merges again.

Next, make sure that every replica is online and has the new definition. A replica that lags behind still lists the old name in its columns, so the query below would not show it. Run `DESCRIBE TABLE t` on each server, and wait until the change of your statement is there on all of them. Then run this on **every** server, with an account that has no row policy on the system tables:

```sql
SELECT DISTINCT column FROM system.parts_columns
WHERE database = currentDatabase() AND table = 't' AND active AND column NOT IN (
  SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 't'
);
```

Find out for each column in the result whether it was dropped or renamed. If one was renamed, continue with "A renamed column" below, and do not run `OPTIMIZE TABLE`. Otherwise run `SYSTEM START MERGES t` on every server, and make sure on each of them that `system.mutations` has no unfinished mutation of the table.

**A dropped column, index or projection.** Rewrite the table once, on any server. `alter_sync = 2` waits for all replicas:

```sql
OPTIMIZE TABLE t FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1, alter_sync = 2;
```

This takes a while and needs free disk space. On engines such as `ReplacingMergeTree` it also merges rows. If it returns an error, the table is not repaired. For a dropped column, run the query above again on every server. It must return nothing. ClickHouse does not list the old files of an index or projection, so there the `OPTIMIZE TABLE` that finished without an error is what counts.

**A new type of a column.** Queries already show the new type, because ClickHouse converts the old values when it reads them. Rewrite the table with the same `OPTIMIZE TABLE` statement. Then run this on every server, with the name of the column. It must return only the new type:

```sql
SELECT DISTINCT type FROM system.parts_columns
WHERE database = currentDatabase() AND table = 't' AND active AND column = 'n';
```

**A new `TTL`,** of a table or a column. Run this once, on any server:

```sql
ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync = 2;
```

It must finish without an error. Like the change itself, it can delete rows or values that have expired.

**A renamed column.** Keep merges stopped on every server, pause writes and make a backup. The values under the old name can be the only copy. Clickbox has no tested steps to repair this on a replicated table, and the copy under [a stopped cleanup](#a-stopped-cleanup) is only for a table on one server. Restore the table from a backup, or work out a copy that fits its engine. The table is repaired when the query above no longer returns the old name on any server and you have compared the values.

**After `schema restore` or `schema push`,** stop here. These commands keep no history, so there is no attempt to resolve. Run `schema diff`, then preview the command again for the statements that it has not sent.

**After `migrate apply`, record the statement.** Only a person can know that every replica is repaired, so say so with `--repaired`:

```sh
npx clickbox migrate resolve <attempt-id> --repaired
```

This sends nothing to the table. Clickbox still checks what it can, and refuses if ClickHouse did not run the statement or can still run it, if a replica failed to run it or has an older definition, if a mutation of the table is unfinished, or if the mutation is not gone. It also refuses every other kind of attempt. `migrate status` keeps showing that a person confirmed the statement and Clickbox did not prove it. If ClickHouse has already removed the statement from its log, the new definition on every replica is enough.

An attempt from a development version of Clickbox that did not record the version of the table stays open, and `--repaired` refuses it too.

### Projections of replicated tables

`MATERIALIZE PROJECTION` and `CLEAR PROJECTION` change no definition. Each one runs as a mutation, and Clickbox records the statement once every replica has finished it. If a replica needs longer than five minutes, the attempt stays open and the message names the replica. Later, run `migrate resolve <attempt-id>`, which sends no statement, or `migrate apply`, which then also runs the migrations that are left. If the mutation fails, `system.mutations` on that replica shows the reason. See [a mutation that fails](#a-mutation-that-fails).

If the answer was lost, or somebody stopped the mutation with `KILL MUTATION`, Keeper can have no mutation that belongs to the attempt. Then finish it by hand:

1. End the CLI process, and restart every proxy between it and ClickHouse, so that the first request can no longer arrive.
2. Run this on **every** server, with an account that sees all queries. It must return nothing. Otherwise wait until the first statement has ended:

   ```sql
   SELECT query_id, query FROM system.processes
   WHERE query_id = '<attempt-id>' OR initial_query_id = '<attempt-id>';
   ```

3. Resolve the attempt again, because the statement can have ended well in the meantime. If it is recorded now, stop here.
4. Run the statement of your migration once, on any server. Write it for the whole table and with no other action, because Clickbox looks for exactly that:

   ```sql
   ALTER TABLE events MATERIALIZE PROJECTION by_user SETTINGS mutations_sync = 2;
   ```

5. Run `npx clickbox migrate resolve <attempt-id>`. It records the statement once every replica has finished each mutation of this kind since the attempt.

Both statements give the same result if they run twice. But if a first `CLEAR PROJECTION` still arrives late, it empties a projection that somebody has built since then. Results stay right, but queries get slower until you run `MATERIALIZE PROJECTION` again.

### Without an answer from `adopt --apply` or `accept`

`migrate adopt --apply` and `schema accept` do not change your tables, but every replica has to confirm what they write to the history. Without that, the row may be there or still arrive, and Clickbox does not send it again. Check the replicas of the journal first. Then:

- **After `migrate adopt --apply`,** run it again. It reads the history and records the baseline only if it is not there. If the first row arrives later, both state the same and count as one. Do not replace a table in between, because the two rows would then name different tables, and Clickbox stops at that history.
- **After `schema accept` wrote a migration,** keep the file and look at `migrate status`. Once it lists the migration as applied, the change is recorded. Do not run `migrate apply` before that, because it would send the statement.
- **After `schema accept` of a [replaced table](drift.md#replaced-tables),** run `schema diff`. Once it no longer shows the table as replaced, the new identity is recorded.

## Recover from a lost table swap

For a copy that stopped before the swap, see [rebuild a table](rebuilds.md#if-it-stops).

`EXCHANGE TABLES` that runs twice puts the original tables back, so Clickbox never sends it again after an unknown outcome. Each attempt records the UUIDs of both tables. Keep writes paused and run `npx clickbox migrate resolve <attempt-id>`. This needs `SELECT` on `system.processes`.

- **The statement is still running.** Clickbox records nothing. Try again later, and do not run the statement yourself.
- **The tables are swapped.** Clickbox records the statement. Run `migrate plan` and `migrate apply` for the rest of the migration.
- **The tables are not swapped, and `system.query_log` shows that ClickHouse refused the statement.** Clickbox records the rejection. Correct the cause and apply again.
- **The tables are not swapped, and there is no such record.** The attempt stays blocked, because the request could still arrive and would then undo a swap that you made. See below.
- **One of the names now has a third table.** The attempt stays blocked. Find out who replaced it before you continue.

In the blocked case, do not run `EXCHANGE TABLES` yourself until you have ruled out that the first request can still arrive:

1. Make sure that the CLI process has ended.
2. Restart every proxy or load balancer between the CLI and ClickHouse, or have its operator confirm that it no longer holds the request and does not send it again.
3. Restart ClickHouse, which drops a request that it has received but not yet started. This deletes the rows of every `Memory` table on the server.
4. Run `migrate resolve` again. If it records the swap or a rejection, stop here and continue as described above.
5. If it reports again that the tables are not swapped, check that both tables still have the UUIDs that the message prints, run the statement once and resolve the attempt again.

If you cannot rule it out, leave the attempt blocked.

Two `migrate apply` processes do not both send a swap: each one looks for other attempts after it records its own, and stops if it finds one. If `migrate resolve` still reports **more than one attempt that Clickbox cannot rule out**, for example because a process was stopped before it could record that it sent nothing, it records nothing for either. Each request could still arrive and undo the other. Clickbox has no command to settle this. Keep writes paused, do not run `EXCHANGE TABLES` yourself, and compare the UUIDs of both tables with the ones in the journal before you decide which table holds which rows.

In a project whose journal records table UUIDs, `schema diff` reports both tables as replaced if they are swapped again later.

If the migration stops between `EXCHANGE TABLES events AND events_new` and `RENAME TABLE events_new TO events_old`, then `events` is already the rebuilt table and `events_new` holds the original rows. Do not drop `events_new`. Run `migrate plan` and `migrate apply` again, which continue with the rename. If the rename itself has an unknown outcome, resolve it first. When it never ran, run it yourself and then resolve it.

## Recover from a lost view replacement

Clickbox never sends `CREATE OR REPLACE VIEW` again after an unknown outcome, because the statement deletes whatever has that name when it arrives. Each attempt records the UUID of the view that it replaces, and every replacement gives the view a new one. Run `npx clickbox migrate resolve <attempt-id>`.

- **The view is new and has the definition from the migration.** Clickbox records the statement. Run `migrate plan` and `migrate apply` for the rest of the migration. If you or somebody else ran the same statement after the attempt, first rule out that the first request can still arrive, as described below. Clickbox cannot tell the two apart, and a late request would delete a table that a later migration creates under this name. If the view is new in this migration and `system.query_log` shows that ClickHouse refused the statement, somebody else created the view that you see. The attempt then stays blocked, except on ClickHouse Cloud and in `Replicated` databases.
- **It is still the old view, and `system.query_log` shows that ClickHouse refused the statement.** Clickbox records the rejection. Correct the cause and apply again. On ClickHouse Cloud and in `Replicated` databases, one replica cannot prove this, so the attempt stays blocked.
- **It is still the old view, and there is no such record.** The attempt stays blocked, because the request could still arrive. See below.
- **The name now has another view or a table.** The attempt stays blocked. Find out who created it before you continue. Do not run the statement over a table, because that deletes its rows.

If the view is new in this migration and does not exist, the attempt also stays blocked until `system.query_log` shows that ClickHouse refused the statement. On ClickHouse Cloud and in `Replicated` databases it stays blocked even then, until the view exists as described below.

In the blocked cases, do not run the statement yourself until you have ruled out that the first request can still arrive. A request that arrives later puts this version of the view back, or deletes a table that has taken its name by then. Follow the first four steps for [a lost table swap](#recover-from-a-lost-table-swap). After that, run `EXISTS TABLE` and `SHOW CREATE TABLE` for the name. If it has the old view, or nothing if the view is new, run the statement from the migration once and resolve the attempt again. If it has anything else, do not run the statement.

If you cannot rule it out, leave the attempt blocked, and do not create a table with the name of the view.

**`CREATE OR REPLACE DICTIONARY`** works the same way, with one difference: ClickHouse refuses to replace a table or a view with a dictionary. So a late request can only put this version of the dictionary back, or replace another dictionary with this name.

## A stopped cleanup

`DROP COLUMN`, `RENAME COLUMN`, `DROP INDEX` and `DROP PROJECTION` change the definition of a table at once. ClickHouse then changes the files of each part in a mutation. `system.mutations` lists it until it is done:

```sql
SELECT command, is_done, latest_fail_reason FROM system.mutations
WHERE database = currentDatabase() AND table = 't' AND NOT is_done;
```

If Clickbox says that ClickHouse is still deleting files, wait until this returns nothing, then run the same command again. Do not use `KILL MUTATION`. It leaves the old files in the table, and nothing deletes them until the parts are rewritten.

If the mutation was stopped, the repair depends on the statement. First look for columns that have stored values but are not defined. Use an account without a row policy on the system tables, because a policy can hide such a column without an error:

```sql
SELECT DISTINCT column FROM system.parts_columns
WHERE database = currentDatabase() AND table = 't' AND active AND column NOT IN (
  SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 't'
);
```

For each of them, find out whether it was dropped or renamed, also by hand. `system.query_log` can show that. The stored values of a renamed column are its only copy, and `OPTIMIZE TABLE` deletes them. So repair all renames first, even if you came here for something else in this table.

**A dropped column, index or projection.** Run `OPTIMIZE TABLE t FINAL SETTINGS optimize_skip_merged_partitions = 0, optimize_throw_if_noop = 1`. It rewrites the whole table without the old files, so it can take a while and needs free disk space. Keep both settings: without the first one, a server or account with `optimize_skip_merged_partitions = 1` skips parts without an error, and their old files stay. On engines such as `ReplacingMergeTree` it also merges rows. Then run the Clickbox command again.

**A renamed column.** The stored values are still under the old name, and queries on the new name return defaults. The next merge deletes the values, so do not run `OPTIMIZE TABLE`. Stop merges at once with `SYSTEM STOP MERGES t`, pause writes and make a backup.

The steps below are only for a table where all of these are true:

- **The engine is `MergeTree`.** Engines such as `ReplacingMergeTree` and `CollapsingMergeTree` can use the order in which rows were inserted to decide which ones stay. A copy does not keep that order, so a later merge could keep an older row.
- **No other column is computed from a renamed column,** with `DEFAULT`, `MATERIALIZED` or `ALIAS`. Rows that do not store such a column compute it from the wrong default, and the copy would store the result.
- **It has no `MATERIALIZED` columns,** because the copy computes them again.
- **No column is called `_part`,** now or before the rename. The copy uses the `_part` of ClickHouse, which names the part of a row, and a column with that name would replace it.
- **No `UPDATE` or `DELETE` is waiting.** The copy would not contain its changes. After you have stopped merges and paused writes, this query must return nothing. It lists unfinished mutations and the changes of lightweight updates:

  ```sql
  SELECT command FROM system.mutations
  WHERE database = currentDatabase() AND table = 't' AND NOT is_done
  UNION ALL
  SELECT name FROM system.parts
  WHERE database = currentDatabase() AND table = 't' AND active AND startsWith(name, 'patch-');
  ```

For any other table, keep merges stopped and restore the table from a backup from before the rename, or work out a copy that fits its engine and columns. Do not delete the original until you have compared every column.

Copy the rows. Use an account that sees every row. A row policy hides rows without an error, also when you compare the counts, and the last steps would delete them. In this example, `a` was renamed to `d`. If the query on `system.parts_columns` found more renamed columns, add each of them and use the same expression for each in the same copy. `t_old` keeps the parts as they are now, so that you can start again if something is missing:

```sql
SYSTEM STOP MERGES t;
CREATE TABLE t_new AS t;
ALTER TABLE t ADD COLUMN a UInt64; -- its type before the rename
CREATE TABLE t_old AS t;
SYSTEM STOP MERGES t_old;
ALTER TABLE t_old ATTACH PARTITION ALL FROM t;
INSERT INTO t_new (id, d)
SELECT id, if(_part IN (
  SELECT name FROM system.parts_columns
  WHERE database = currentDatabase() AND table = 't' AND active AND column = 'a'
), a, d) FROM t;
```

List every column of the table in the `INSERT`, except `ALIAS` and `EPHEMERAL` columns, which store nothing. Compare the number of rows and the values of every column in `t_new` with what you expect, because a merge can already have deleted some. Only then put the rows back. This does not run materialized views again:

```sql
TRUNCATE TABLE t;
SYSTEM START MERGES t;
ALTER TABLE t DROP COLUMN a; -- and every other column that you added
ALTER TABLE t ATTACH PARTITION ALL FROM t_new;
```

Drop `t_new` and `t_old` when `t` is right, and keep the backup until then.

**The name is already in use again.** An older version of Clickbox, or a statement that you ran yourself, can have added the name before the files were gone.

- An index: if its cleanup was stopped, or if you do not know, repair it. Run `ALTER TABLE t CLEAR INDEX x`, wait until that mutation is done, and then run `ALTER TABLE t MATERIALIZE INDEX x`. This reads the table but changes no rows. You can compare the result of a query, such as a `count()` with a filter, with and without `SETTINGS use_skip_indexes = 0` while nothing writes to the table. Another result means that the index is wrong. The same result does not prove that it is right, because another value can still be missing. `MATERIALIZE INDEX` alone keeps the old files.
- A projection: see [old files of a projection](#old-files-of-a-projection).
- A column: rows from before the drop show the old values instead of the default. `ALTER TABLE t CLEAR COLUMN c` sets the column to its default in every row, so it also deletes the values that were written since then. If you need those, copy the rows to a new table instead.

**What Clickbox cannot see.** On a [replicated table](migration-reference.md#replicated-tables), it looks for old files only on the server that it is connected to. If somebody stopped a cleanup with `KILL MUTATION`, check the parts on every replica before you add the name again. After a server restart, or after `DETACH TABLE` and `ATTACH TABLE`, ClickHouse no longer reports the files of an index whose cleanup was stopped. Clickbox then adds an index with that name, and the index hides rows. If you stopped the cleanup of an index, rewrite the table with the `OPTIMIZE TABLE` statement above before you use its name again. Clickbox still finds the files of a column. Clickbox notices a row policy that hides parts of the table from the account. It cannot notice one on `system.mutations` that hides an unfinished cleanup, or one on `system.parts_columns` that hides a column by its name. So the account that applies migrations needs to see all rows of the system tables. With replicated tables, Clickbox looks only at the replica that it is connected to.

**Detached partitions.** A detached partition keeps its old files. If you attach it after its table dropped a column, an index or a projection and used the name again, its rows show the old values of the column, the index hides rows, or the projection gives wrong results. If you attach it before the name is used again, Clickbox finds the values of the column, but not the files of the index or projection. So attach the partition first, rewrite the table with the `OPTIMIZE TABLE` statement above, and only then use the name again. If the name is already in use, attach the partition and then use the repairs above.

### Old files of a projection

If the cleanup of a dropped projection was stopped and you add a projection with the same name, the new one can read the old files.

**If the migration that adds it is not applied yet,** clear the projection in the same migration, right after you add it:

```sql
ALTER TABLE t ADD PROJECTION p (SELECT a ORDER BY a);
ALTER TABLE t CLEAR PROJECTION p;
ALTER TABLE t MATERIALIZE PROJECTION p; -- optional
```

**If it is applied,** run these two statements yourself, or write them in a new migration:

```sql
ALTER TABLE t CLEAR PROJECTION p SETTINGS alter_sync = 1;
ALTER TABLE t MATERIALIZE PROJECTION p SETTINGS mutations_sync = 1;
```

`CLEAR PROJECTION` deletes all files of the projection, old and new. That is the whole repair. `MATERIALIZE PROJECTION` builds the projection for the stored rows and reads the whole table. Without it, queries are right but slower. No rows change. This also works when results are already wrong. `MATERIALIZE PROJECTION` alone, or `OPTIMIZE TABLE`, does not repair them.

**Results can be right at first and become wrong only after the next restart of the server,** or after `DETACH TABLE` and `ATTACH TABLE`. So a comparison right after you add the projection proves nothing.

Clickbox finds the old files only until the server restarts, because ClickHouse does not report them after that. So it prints a note when an earlier run dropped a projection and a migration adds the name again. It leaves the note out if the same run clears the projection later, cannot stop in between at a backfill or at the copy of a rebuild, and the table is not replicated. On a replicated table, `CLEAR PROJECTION` is done when the replica that Clickbox is connected to is done, and the others can still have old files. Check that [they are done too](#other-replicas) before you rely on it. If the cleanup was never stopped and you attached no old partition, there is nothing to do.

To look first, run `CHECK TABLE t SETTINGS check_query_single_value_result = 0`. It reads the whole table and reports `Found unexpected projection directories` for old files. Run it before you add the projection. When results are already wrong, it finds nothing.

`ATTACH PARTITION` can bring old files too, also long after you added the projection. Clickbox prints no note then, so clear the projection after you attach the partition. Clearing it earlier does not help.

## A key that became hidden

ClickHouse does not return the keys and passwords in a definition. It writes `[HIDDEN]` instead, for example `HMAC('sha256', email, '[HIDDEN]')`. Earlier versions of `clickbox-cli` copied that text. With `HMAC` the result is valid SQL, so ClickHouse then **computes with the text `[HIDDEN]` as the key**, without an error.

You can be affected if a default, a TTL or a view calls such a function and you used one of these commands of `clickbox-cli` 0.9.0. `migrate adopt` in 0.8.0 did the same. We did not check every command in earlier versions, so search your files if you used one.

| Command | Where the text ended up |
| --- | --- |
| `migrate adopt` | The baseline in `migrations/`, and `schema/` |
| `migrate generate`, `migrate revert`, `schema accept` | A migration |
| `schema pull --external` | `external/` |
| `schema push`, `schema restore` | Only in the database |
| `clickbox dev`, for a change to an existing local database | Only in the local database. Run `clickbox dev --reset`. |

These commands now stop instead. `migrate check` and `migrate plan` warn about each statement in `migrations/` that has the text, also after it was applied.

**1. Search your files:**

```sh
grep -rnF '[HIDDEN]' migrations schema external
```

Put the right key into the files in `schema/` and `external/`. For a migration, it depends on whether a database has it:

- **No database has it yet.** Write the right key into the migration and apply it. Nothing else is needed. For a baseline that you have not recorded with `migrate adopt --apply`, delete it together with `schema/`, and adopt again without the objects that have a key.
- **A database has it.** Do not edit the migration, because Clickbox then refuses it. Every database where `migrate apply` ran it uses the wrong key, also for rows written since then. Continue with the next steps. The database that you ran `migrate adopt` or `schema accept` on still has the right key, because they only record what is there.

**2. Look at the values in each database.** Neither `schema diff` nor `SHOW CREATE TABLE` can tell you which key an object uses, because both keys look the same there. Compute the value with the wrong key and count the rows that have it. Do the same for the table that a materialized view writes to, and for an ordinary view:

```sql
SELECT count() FROM users WHERE email_hash = hex(HMAC('sha256', email, '[HIDDEN]'));
```

A TTL shows nothing like that. If you are not sure, set it again.

**3. Correct the definition.** Run `npx clickbox migrate create fix_key` and write the statements there, with the right key. Correct the files in `schema/` as well.

```sql
CREATE OR REPLACE VIEW hashed_users AS SELECT id, hex(HMAC('sha256', email, 'your-key')) AS email_hash FROM users;
ALTER TABLE write_hashes MODIFY QUERY SELECT id, hex(HMAC('sha256', email, 'your-key')) AS email_hash FROM users;
ALTER TABLE users MODIFY TTL created + INTERVAL 30 DAY DELETE WHERE email_hash = hex(HMAC('sha256', 'test@example.com', 'your-key'));
```

A migration cannot change a default to an expression. Run that statement yourself on every database, including a new one after its first `migrate apply`, because the old migration still has the wrong key:

```sql
ALTER TABLE users MODIFY COLUMN email_hash String DEFAULT hex(HMAC('sha256', email, 'your-key'));
```

**4. Compute the stored rows again.** The new definition does not correct them. Only an ordinary view is right at once. Rows that a default or a materialized view already wrote keep the wrong value until you replace it, and rows that a TTL deleted are gone:

```sql
ALTER TABLE users UPDATE email_hash = hex(HMAC('sha256', email, 'your-key')) WHERE email_hash = hex(HMAC('sha256', email, '[HIDDEN]'));
```

If the table of a materialized view does not have the original column, fill it again from the source. Anything that copied the wrong values, such as an export, needs the same.

**The key is then in your files, and `migrate plan` prints it**, as with any SQL that you write yourself. Keep it out of CI logs. If it must not be there, compute the value in your application instead.

## Undo or reorder a migration

Two more commands produce forward corrections.

- `npx clickbox migrate revert <migration-directory-name>` generates a new migration that undoes a supported change. Update `schema/` to match. Reverting a schema cannot recover deleted rows. It refuses a migration with `EXCHANGE TABLES`. To undo a migration that creates a view, pass `--drop-view` with its name. For a [dictionary](migration-reference.md#revert-a-dictionary), pass `--drop-dictionary`. For a table, pass `--drop-table` and `--allow-destructive`. To undo a rename, pass `--rename` or `--rename-table` with the names the other way round. A view that it restores lists the columns that it had, even if `schema/` does not.
- `npx clickbox migrate rebase <migration-directory-name>` reorders an unpublished migration from your branch against a trusted target. Preview it, confirm the migration is unpublished everywhere, then repeat with the confirmation token.

The preview also lists `jobs` whose `backfill.json` names the migration. Set `requires` in those files to the new directory name after the rebase. Until then, the jobs refuse to run. It lists backfills that have started but are not verified, or whose history shows overlapping runs, under `unfinished`, or `null` if it cannot read their history. Finish them before you apply the migration, because a schema change to their tables would stop them from resuming.

`rebase` stops if a job names your migration in `requires` and an applied migration already waited for that job. Your migration would come after the one that waited, so a new database could never run either. Set `requires` back to an earlier migration.

### Rebase while other migrations are pending

`rebase` moves a migration to the end, so it needs every other migration to be applied. If some are pending and yours comes before a migration that is already applied, `rebase` stops and changes nothing. `migrate plan`, `migrate apply` and the `backfill` commands do not work either until the order is fixed.

If another target already has all the others, rebase against that target. If neither the pending migrations nor yours are published anywhere, keep the order by hand:

1. Rename the directory of your migration to a timestamp after the last migration that has started and before the next one. Never rename a migration that has started, even if only some of its statements ran. If no timestamp is free, first give the later migrations new ones in the same order.
2. Update `requires` in every `backfill.json` that names a directory you renamed.
3. Finish every [backfill](backfills.md#make-a-migration-wait-for-a-backfill) that has started. If a schema change to its tables comes first, the job can no longer resume.
4. Run `npx clickbox migrate plan`, then `npx clickbox migrate apply`. It stops at a migration that waits for a backfill that is not verified. Check `npx clickbox backfill status <job>`, then run, resume or [reverify](backfills.md#after-a-schema-change) the job and apply again.

### Move a migration that waits for a backfill

`rebase` does not move a migration with its own `requires.json`. On a new database, its job could then run after every migration that is already applied, and `rebase` cannot check that the job still works there. If your migration is not published anywhere, move it by hand:

1. Look at each migration between the old position and the new one, which is after the last migration that has started. Check that `backfill.sql` and `verify.sql` still work after it. Include tables that they read through a function or a view, and tables that a view fills from the destination.
2. If your migration writes rows, move it only if nothing between the two positions reads or changes a table that it reads or writes. That includes views, and every backfill that can run in between. In the new order, they can miss the new rows or count them twice, and verification can still pass. If something does, first work out how each of those tables gets the right rows.
3. If the job files do not fit and the job has not started, change its files. If it has started, leave them as they are, because a changed job cannot resume. A new database then cannot run the job in this order.
4. Follow the steps in [Rebase while other migrations are pending](#rebase-while-other-migrations-are-pending), even if no other migration is pending. They finish started backfills before a schema change can strand them.

## Long-running statements

Because Clickbox never retries a statement whose response was lost, commands that change the target wait for slow work instead of timing out. Commands that only read fail fast when the server stops answering.

| Statement | Time allowed without a response |
| --- | --- |
| Synchronous column modification, such as a type rewrite | 30 minutes, then the CLI [watches the server](#column-type-rewrites) |
| `MATERIALIZE PROJECTION` and `CLEAR PROJECTION` | 30 minutes, then the CLI [watches the server](#projections-of-stored-rows) |
| Other statements from `migrate apply`, a confirmed `schema restore` or `push`, and backfill batches | 1 hour |
| Commands that only inspect the target or record a decision, such as `migrate status`, `plan`, `resolve`, `schema diff` and every preview | 30 seconds |
| Live query analysis | 30 seconds, with its own server-side limits |

The CLI asks ClickHouse for a progress header every 10 seconds. Statements that move rows through a query, such as a backfill batch, send them, which keeps the socket and most load balancers active. The CLI accepts up to 1 MiB of these headers, which is several hours of progress.

Override the defaults with query parameters in `CLICKBOX_URL`, for example `?request_timeout=600000`, or `?clickhouse_setting_http_headers_progress_interval_ms=5000` behind a proxy with a shorter idle timeout. The client logs a warning for each overridden value. These parameters apply to every connection made from that URL, including live query analysis, and one `request_timeout` replaces both migration limits.

If the connection still drops, the attempt has an unknown outcome and blocks further runs. Check `system.query_log` for the attempt's query ID before continuing.

### Column type rewrites

A type rewrite, such as widening an integer, runs synchronously and sends nothing until it finishes. A large table can take longer than the 30 minutes above, or longer than the idle timeout of a proxy or load balancer in front of ClickHouse.

For a [replicated table](#replicated-tables), `apply` waits for every replica, up to five minutes after the answer or after the connection is lost. A rewrite that takes longer leaves the attempt open. Later, run `migrate resolve <attempt-id>`, which sends no statement, or `migrate apply`, which then also runs the migrations that are left. The rest of this section is about a table on one server.

ClickHouse keeps rewriting after the client has gone, so `apply` does not give up when that connection is lost. It prints a notice and checks the server every few seconds.

```text
Connection lost during the rewrite of events.n. Waiting for the server to finish it.
```

When every stored part holds the new type and the table has no unfinished mutation, `apply` records the statement and continues with the rest of the migration. You can leave it running.

The attempt is left with an unknown outcome, as for any other statement, if the rewrite fails, if the statement never reached the server, or if the CLI can no longer reach it. The same applies when you stop the CLI while it waits. The rewrite carries on without it. Once it has finished, run `migrate resolve` with the attempt ID. It records a rewrite on the same evidence: the new type in every stored part, and no outstanding or failed mutations on the table.

### Projections of stored rows

This section is about a table on one server. For the others, see [projections of replicated tables](#projections-of-replicated-tables).

`MATERIALIZE PROJECTION` and `CLEAR PROJECTION` run as mutations and change no definition. So Clickbox looks at `system.mutations` to see whether one has finished. Each attempt records the last mutation of the table from before it, so an older one does not count.

If the connection drops, ClickHouse continues, and `apply` checks it every few seconds until it is done. If `apply` cannot reach the server or you stop it, the attempt has an unknown outcome. Clickbox never sends the statement again by itself. Run `npx clickbox migrate resolve <attempt-id>`:

- **The mutation is done.** Clickbox records the statement.
- **It is still running.** Clickbox records nothing. Try again later.
- **It fails.** ClickHouse keeps trying, so the attempt stays blocked. The message has the reason and the ID of the mutation. See [below](#a-mutation-that-fails).
- **It was killed, or ClickHouse refused the statement.** Clickbox records that it did not finish, and the next `migrate apply` sends it again. No rows have changed. This needs the exception in `system.query_log`, which is written a few seconds later.
- **The server has no record of the statement.** The attempt stays blocked. First make sure that the request can no longer arrive: end the CLI process, and restart every proxy between it and ClickHouse. Then run the statement yourself once, for the whole table and not for one partition, and resolve again. A `CLEAR PROJECTION` that still arrives later deletes what a `MATERIALIZE PROJECTION` has built by then. Queries stay right, but are slower.

If `apply` itself gets the answer that the mutation was killed, it records that at once, and the statement stays pending.

#### A mutation that fails

Look at it first, with the ID from the message:

```sql
SELECT command, latest_fail_reason FROM system.mutations
WHERE database = 'app' AND table = 'events' AND mutation_id = 'mutation_12.txt';
```

If the cause can be corrected, such as a full disk, correct it. ClickHouse then finishes the mutation by itself, and you can resolve the attempt.

If not, and the command is the statement of your migration, stop it with `KILL MUTATION` and the same conditions. No rows change. Then resolve the attempt.

If the message says that an earlier mutation fails, your statement waits for that one. Do not kill it before you know what it changes, because an `UPDATE` or `DELETE` could stay half done.

#### Other replicas

In a project with [replicated tables](#projections-of-replicated-tables), Clickbox waits for all replicas. In any other project, it looks only at the server that it is connected to. If the table has more replicas, each one does the same work itself. Until it has built a projection, queries on it are right but slower. To see whether they are done, run this on each of them, or use `clusterAllReplicas`:

```sql
SELECT mutation_id, create_time, command, is_done, parts_to_do FROM system.mutations
WHERE database = 'app' AND table = 'events' AND command LIKE '%PROJECTION%'
ORDER BY create_time DESC;
```

A replica is done when the row for your statement has `is_done = 1`. Do not look only for unfinished mutations: a mutation that was killed is no longer listed, so an empty list does not prove that a `CLEAR PROJECTION` has finished. If the row is missing on a replica, look at whether its parts still have the projection, in the `projections` column of `system.parts`. If you are not sure, run the statement again there, because both are safe to run twice.
