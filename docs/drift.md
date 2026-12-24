# Fix schema drift

Drift means the live database no longer matches the migrations applied to it, usually because someone changed a table by hand. Clickbox shows you the difference and helps you keep the change or undo it.

## Check for drift

`schema diff` compares the migrations applied on a target with its live metadata and exits non-zero on drift.

```sh
npx clickbox schema diff
```

```text
No managed drift
```

## Choose a fix

Finish or set aside pending work first. Each command below previews the SQL. Review it, then repeat with `--confirm <token>` and, where required, `--allow-destructive`.

| Command | Effect |
| --- | --- |
| `npx clickbox schema accept` | Captures supported live changes as a forward migration and records it on this target. Update `schema/` to match. |
| `npx clickbox schema restore` | Applies corrective SQL to return managed objects to the recorded state. |
| `npx clickbox schema push` | Applies desired SQL directly to a disposable target. This bypasses history and can leave drift. |

## Before you restore

Restore puts missing columns back in their recorded positions. Existing rows read the column defaults. Dropped values cannot be recovered. Restore can also reset extra MergeTree settings to server defaults. Review those defaults before confirming. If the offline check cannot run such a setting, for example `storage_policy`, and a TTL also differs, restore stops and shows the statement to run first. `schema accept` records changed settings, except those that a migration cannot use. It names them.

To replace a drifted materialized view whose live query cannot be replayed locally, pause ingestion and preview `schema restore --preserve-history --allow-destructive`. The recorded query is verified before replacement. Existing destination rows are preserved.

If a table was renamed outside Clickbox, restore the original name before generating the rename. Accepting a schema cannot prove the previous identity.

`schema accept` can record an integer widening that was made directly on the server, once every stored part holds the new type. While that rewrite is still running, or after it failed, `accept` stops and asks you to wait and inspect `system.mutations`. `restore` and `push` never change a column's type. Use a migration for that.

## Ordinary views

`schema accept` records a changed view in the new migration, with the columns that it has on the target. It does not touch the view. The migration also replaces the views that read a changed view or a column with another type, so that other targets give them the right types. If the view, or a view that reads a changed object, returns outdated types, fix it on the target first. `accept` can also refuse a correct view whose types depend on a server setting, such as `enable_extended_results_for_datetime_functions`. Then write a migration that creates the view without a column list. If someone dropped a view, pass `--drop-view active_users` to accept that. For a materialized view that [kept its own rows](existing-database.md#drop-a-view-that-keeps-its-own-rows), this works only if its internal table is gone too.

`schema restore` and `schema push` drop a changed view and create it again, together with the managed views that read it. Queries on these views fail in between. They do not use `CREATE OR REPLACE VIEW`, because it would delete a table that has taken the name. If another kind of object has the name, they stop, and you decide what to do with it.

## Dictionaries

`schema accept` records a changed dictionary as `CREATE OR REPLACE DICTIONARY` in the new migration, with the definition that it has on the target. It does not touch the dictionary. If someone dropped it, pass `--drop-dictionary countries` to accept that. The usual rules apply to the new definition: it can only read a table from your migrations, and must still have what your defaults and views use.

`schema restore` and `schema push` replace a changed dictionary in one step, so its name always exists. It then has to load again, and the next query or insert that uses it fails if the source is down. If the new definition lacks something that the live one has, such as an attribute, both commands look for uses outside your migrations and list other dictionaries, as [`migrate plan` does](migration-reference.md#dictionaries). They look again right before the statement.

That last look skips the tables and views from your migrations. If someone changes one of these while the command runs, so that it needs what the dictionary loses, Clickbox still replaces the dictionary. It then [reports the change at the end](migration-reference.md#replace-a-dictionary), with "Target verification failed".

Some definitions need your decision first:

- **Inline credentials, or something else that Clickbox does not support.** No command shows, records or replaces this dictionary, because the only copy of a password could be lost. To keep it, put its address and credentials in a [named collection](https://clickhouse.com/docs/operations/named-collections), create it again with that collection and run `schema accept`. Otherwise replace it yourself with the statement in the message.
- **A table that your migrations do not have, or a column that the table on the target does not have.** `restore` and `push` show the statement to run yourself, and `accept` refuses the definition.
- **A table or a view with the name of the dictionary.** All three commands stop. Find out who created it.

## Replicated tables

In a project with [replicated tables](migration-reference.md#replicated-tables), `schema accept`, `schema restore` and `schema push` work from any server. All servers share the history, so accept a change once. ClickHouse also runs each statement of `restore` and `push` on every server.

**`schema diff` shows only the server that you connect to.** After an `ALTER`, a replica can show the old columns until it has caught up. A difference there can then be a delay, not drift, and a real one can be missing. Compare with another server, or look at `system.replication_queue`.

With `--confirm`, these three commands check this. If the project manages a replicated table, they need `SELECT` on `system.zookeeper`. They stop if a replica does not have the current definition of a table, or if somebody changes the database while they read it. The previews only warn. They cannot notice a replica that kept old parts because somebody stopped an earlier change with `KILL MUTATION`. If that can have happened, [check every replica](recovery.md#a-stopped-change-of-a-replicated-table) first.

After each statement, `restore` and `push` wait until every server has the change. Their approval also covers the set of replicas, so preview again after you add or remove a server. Before the first migration, `push` can tell two environments apart only if their Keeper paths or host names differ, so check `CLICKBOX_URL` before you confirm. They refuse a view that reads a table with a replica outside the database, because that view would miss rows. They also refuse a new table without a replicated engine if the database has several replicas.

`schema accept` does not record that a [materialized view without a `TO` table](existing-database.md#materialized-views-without-a-to-table) is gone, because each server had its own rows of it. Use `migrate generate --drop-view` and `migrate apply`, which checks that every replica has run the drop.

`schema accept` can record a wider integer type of a column, with `--allow-rewrite`. Every replica must have finished changing its stored values.

## If restore or push stops halfway

These two commands keep no record of their statements. Right before each statement that changes or drops something, they check that the object is still the one from the preview. A short moment remains between the check and the statement. If a statement fails, no later one is sent, and the message says how many ran.

If the response to a statement is lost, nobody knows yet whether it ran. Clickbox never sends it again by itself. The message has the query ID:

1. Look for the ID in `system.processes`. While it is there, the statement is running.
2. Then look in `system.query_log` on the server that ran it. A `QueryFinish` row means that it succeeded. If you find no row, the request may still arrive, so do not run the command again yet.
3. When you know that it has ended, run `schema diff` and preview the command again. The preview starts from what the target has then.

### Check each server after a stop

With [replicated tables](#replicated-tables), a statement can be done on one server and not yet on another. The message then says how many statements ran on every server, and what is known about the last one. If it names a replica that has not run the statement yet, do not send the statement yourself: that replica still has it in its queue. Find out why it is behind.

1. Look up the query ID in the DDL log of the database, on any server. Put in its Keeper path, which `SELECT zookeeper_path FROM system.database_replicas WHERE database = currentDatabase()` shows:

   ```sql
   SELECT name, value, numChildren FROM system.zookeeper
   WHERE path = '<zookeeper path>/log' AND value LIKE '%<query ID>%'
   ```

2. If there is a row, look at `path = '<zookeeper path>/log/<name>'` in the same table. With `try`, the first server still works on the statement, so look again later. ClickHouse refused the statement, and it never runs, only if you see `active` and `synced` but neither `try` nor `committed`, twice in a row, and the number of rows equals `numChildren` from step 1. Anything else without `committed` shows nothing: the entry can be old, or a row policy can hide a part of it.
3. With `committed`, `path = '<zookeeper path>/log/<name>/finished'` has a row for each server that has run the statement. The value `0` means that it succeeded there. Any other value is the error. Wait until every server is listed.
4. If there is no row, the request may still arrive, or ClickHouse has already removed the old entry. Look in `system.processes` and `system.query_log` on every server that can have received the request, as described above. Do not run the command again until you know that it has ended.
5. For a changed column, index, projection or `TTL`, a server can have run the statement and still show the old definition. Check that `system.replication_queue` on each server has no `ALTER_METADATA` or `MUTATE_PART` entry for the table. If the message says that Keeper no longer has the mutation, `schema diff` can show no difference although a replica still has old parts. [Check and repair every replica](recovery.md#a-stopped-change-of-a-replicated-table) first. `restore` and `push` keep no history, so there is nothing to record after that.
6. Then run `schema diff` on each server. Once they agree, preview the command again. It sends only what is still missing. If `push` has already created an object that no migration has, it stops and names it, so write a migration for the rest or drop that object first.

## What counts as drift

Definitions are compared by meaning, not by text. The order of table settings, the database name in front of a local table and the state versions that newer servers write inside `AggregateFunction` types are not drift. If a migration names a state version, it must match. A setting that exists on only one side is drift, even when its value equals the server default.

If a view migration declares no column list, its live column types may differ from local replay as long as the server infers them from the same query. This also holds for an ordinary view that is older than a column of its table. A declared list must match.

### Keys and passwords

`schema diff` prints definitions from the server, so treat its output like your schema. ClickHouse replaces the passwords of engines, sources and table functions, and the keys of functions such as `encrypt` and `HMAC`, with `[HIDDEN]`. It does not hide a literal in any other expression or in a comment. ClickHouse 26.4 to 26.7 hide less: they show the key of `sipHash64Keyed`, `sipHash128Keyed` and `sipHash128ReferenceKeyed`, and a password in the URL of a dictionary. `schema diff`, `migrate adopt`, `schema accept` and `schema pull` then print or write such a `sipHash` key like any other number. They never do that with a dictionary that has a password. If the server has `display_secrets_in_show_and_select` on, the account has the `displaySecretsInShowAndSelect` grant and its profile sets `format_display_secrets_in_show_and_select`, nothing is hidden. Do not use such an account for Clickbox.

**`schema diff` cannot see a changed key that the server hides.** The old and the new definition look the same. For most functions, such as `HMAC` and `encrypt`, `migrate generate` and `migrate check` cannot see it either, so write a migration by hand when you change one.

Clickbox does not know the value behind `[HIDDEN]`, so it never writes or sends a definition that has it. `accept`, `restore`, `push`, `pull` and `migrate adopt` stop and name the object. Objects that do not change are not affected. If an earlier release already used that text as a key, see [a key that became hidden](recovery.md#a-key-that-became-hidden).

`sipHash64Keyed`, `sipHash128Keyed` and `sipHash128ReferenceKeyed` are the exception for new migrations: `migrate generate` and `migrate check` do see a changed key there. When Clickbox compares such an object with the server, it leaves out a key that the server hides. The rest of the definition must match. So `restore`, `push` and `accept` do not touch an object where only that key may differ, and if the reply to an `ALTER` that changes only the key is lost, `migrate resolve` cannot prove that it ran.

### Replaced tables

A `replaced` difference shows the recorded and live UUIDs of a managed table, even when the definitions match. Check the replacement's data before confirming `schema accept`. This records the new identity on this target only. It creates no migration and restores no data. Run `schema diff` again to review any remaining definition changes. The same works for an adopted [materialized view without a `TO` table](existing-database.md#materialized-views-without-a-to-table) that was created again with the same definition. The new view does not have the old rows, so [get them back](existing-database.md#if-the-view-was-dropped) first.

If a view that Clickbox does not manage writes to the table with `REFRESH` but without `APPEND`, every refresh replaces it. `schema diff` names that view, and `schema accept` stops until you drop it, because the next refresh would replace the table again. For a view in your migrations, a new UUID is expected and is [not drift](migration-reference.md#views-that-replace-their-table). To correct such a table, `schema restore` and `schema push` drop the view, change the table and create the view again. The table then keeps its rows until the next scheduled refresh.
