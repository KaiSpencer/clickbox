# Use an existing database

Bring a database you already run under Clickbox. Adoption saves your current tables, views and dictionaries as SQL files, then records them as the starting point for future [migrations](migrations.md). It copies no rows and runs no DDL on your database.

## Export your schema

Set `CLICKBOX_URL` to the existing database and name the objects you own. Leave out every `--table` flag to export all visible application tables, views and dictionaries in the selected database.

```sh
npx clickbox migrate adopt --table events --table totals --table country_counts
```

Clickbox reads metadata, orders the objects by what they use and replays the exported DDL in disposable chDB. It writes one SQL file per object under `schema/`, a timestamped baseline migration and the project ID. It copies no rows and writes nothing to the target. It refuses to overwrite an existing schema directory or migration history.

Review the object list, because the server can hide objects from your account, and check the generated definitions for sensitive literals and environment-specific details before you commit them.

## Record it on each database

The export includes a baseline, which is a migration that describes the schema you already have. Recording the baseline tells Clickbox not to create those objects again.

Use the same committed baseline and project ID in every environment, and pause schema changes while you verify a target.

**With replicated tables**, run `migrate adopt --apply` once, on any server, because all of them share the history. First set up [what `migrate apply` needs](migration-reference.md#before-the-first-apply), including `SELECT` on `system.zookeeper`. Clickbox records the baseline only if every replica has the current definition of each table. It cannot notice a replica that kept old parts because somebody stopped an earlier change with `KILL MUTATION`. If that can have happened, [check every replica](recovery.md#a-stopped-change-of-a-replicated-table) first. `migrate adopt` works without all that, and warns about what is missing.

| Target | Command | Result |
| --- | --- | --- |
| Existing database that matches the baseline | `npx clickbox migrate adopt --apply` | Verifies the recorded objects and records the baseline without running its DDL |
| Empty database | `npx clickbox migrate apply` | Creates the objects, then runs later migrations. Refuses a [dictionary lookup with a constant key](#dictionaries). |
| Missing or mismatched objects | `npx clickbox migrate adopt --apply` | Stops before recording anything. Reconcile the differences, then try again. |

After recording, use `migrate status` and `migrate apply` as usual. Objects outside the baseline stay unmanaged. If a baseline object already exists on a target that has not recorded the baseline, `plan` and `apply` stop before creating the others.

The runner applies the committed migration SQL, not the files in `schema/`. After editing an exported definition, [generate a migration](migrations.md#generate-a-migration) before you deploy.

## Limits

- Full adoption checks database-wide `SHOW TABLES` with `CHECK GRANT`. With narrower permissions, name each intended object using `--table`. Missing or invisible names stop capture.
- Adoption covers one database and the [supported SQL](migration-reference.md#supported-sql). If it finds an object it cannot adopt, it names the object and the reason. Use `--table` to select the others.
- For a materialized view with a `TO` table, include that table. For every materialized view, either select its source or [pull it as an external contract](#tables-you-do-not-manage) first.
- A table that a view [replaces on a schedule](migration-reference.md#views-that-replace-their-table) can only be adopted together with that view, because each refresh gives the table a new identity. This needs a database with the `Atomic` engine. If the view is in another database, use `--table` to select other objects.
- An object with a key that ClickHouse [hides](drift.md#keys-and-passwords), such as a view with `HMAC`, cannot be adopted or pulled, because Clickbox does not know the key.
- Full adoption skips internal tables of ClickHouse that belong to no view, and lists them. A running refresh uses one named `.tmp.inner_id.<uuid>`. Others, such as `.inner_id.<uuid>`, can be left over from a crash and can still hold rows. Clickbox never drops them.
- Database qualifiers are removed, so the target database can have a different name in each environment.
- Verification compares server-rendered definitions conservatively. A formatting or version difference can need review even when the schemas are equivalent.

## Ordinary views

Adoption includes [ordinary views](migration-reference.md#ordinary-views). If you use `--table`, also select everything that the view reads.

ClickHouse keeps the columns and types that a view had when it was created, so a view can be older than its tables. If a view still returns an old type, or a column that its query no longer returns, adoption stops and prints a `CREATE OR REPLACE VIEW` statement for each such view. Replacing a view changes what its readers get, so review the statements, run them yourself and adopt again. A view that only misses newer columns is adopted as it is.

A view keeps its [`DEFINER` or `SQL SECURITY` clause](migration-reference.md#ordinary-views), with the name of the user.

Some views cannot be managed, such as those with query parameters. See [what is not supported](migration-reference.md#ordinary-views).

## Materialized views without a `TO` table

Such a view keeps its rows itself, in an internal table named `.inner_id.<uuid>`. Dropping the view deletes those rows. Adoption saves the view with its columns, engine, keys, TTL and settings, and never writes the internal table to a file. This is the only way to bring one under Clickbox: a new view needs [an explicit `TO` table](migration-reference.md#view-queries).

What you can do with an adopted one:

- Read it in queries and in ordinary views. It then works like a table, but `clickbox explain` does not support it.
- Check it for drift with `schema diff`. This includes changes that someone made to the internal table, such as another TTL, but not a comment on that table.
- Change its source table, as long as the view does not use the changed column.
- [Drop it with its rows](#drop-a-view-that-keeps-its-own-rows), after you approve that.

What Clickbox refuses:

- Creating it in another database. `migrate plan` and `apply` stop there if your baseline has such a view. `clickbox dev` can create it in its own local database.
- Changing or renaming the view, and inserting into it.
- Repairing a changed view with `schema restore`, `push` or `accept`, because that would lose rows. Undo the change on the server yourself. If someone dropped the view and created it again with the same definition, `schema accept` works: it records the new UUID, as for [a replaced table](drift.md#replaced-tables). The new view starts without the old rows. [Get them back first](#if-the-view-was-dropped), because ClickHouse keeps them for a few minutes only.
- Dropping or renaming its source table, or changing a column that it reads.
- Using it in a dictionary, another materialized view or a [backfill](backfills.md).
- Adopting one with `REFRESH`, in a database with the `Ordinary` engine, or with a `Replicated…MergeTree` engine.
- Recording the baseline in a [`Replicated` database](migration-reference.md#replicated-databases) with several replicas, because each replica would keep other rows for the view.

**A materialized view whose source is such a view never runs.** The source is the first table in its `FROM`. ClickHouse creates the view without an error, but does not run it when rows arrive. A view with `REFRESH` is not affected, because it runs on a schedule. Adoption stops and names such a view if it is among the objects that you adopt. It does not look at views in other databases, or at those that you leave out with `--table`.

To get a view that Clickbox can manage in full, create a table and a new materialized view with `TO` that writes to it. Then [backfill](backfills.md) the older rows and let your queries read the new table. When nothing needs the old view any more, [drop it](#drop-a-view-that-keeps-its-own-rows).

To adopt the view, an account needs `SHOW TABLES` and `SHOW COLUMNS` on the database, because it has to see the internal table.

### Drop a view that keeps its own rows

**`DROP VIEW` deletes the internal table with all its rows.** ClickHouse keeps that table for a few minutes only, so copy what you still need first.

1. Remove the view from `schema/`, and generate a migration that names it:

   ```sh
   npx clickbox migrate generate drop_counts --drop-view counts --allow-destructive
   ```

2. Run `npx clickbox migrate plan` on the target. For each such view, it says how many rows and bytes the internal table has, and that they are deleted. The number of rows is the one at that moment. Rows that arrive later are deleted too, and need no new approval.
3. Apply it with the `--confirm <token>` from the plan.

The approval is for this view and this internal table. Clickbox compares the UUIDs of both again right before it sends the statement, and stops if either was replaced. ClickHouse cannot make that check part of the statement, so do not replace them by hand during a deployment. Clickbox also stops if another object reads the view or its internal table by name. It finds only objects that the account can see, so use one with `SHOW TABLES` on every database that could read them. It cannot see queries in applications.

Clickbox does not drop such a view in a [`Replicated` database](migration-reference.md#replicated-databases), except on ClickHouse Cloud, because every other replica can hold rows that the plan does not show. If the database has only one replica, you can drop the view yourself and then run `migrate apply`, which records that it is gone. With several replicas, `migrate apply` refuses to run at all.

If the response is lost, Clickbox never sends the statement again. Run `npx clickbox migrate resolve <attempt-id>`. It records the drop when both the view and its internal table are gone.

**If the view is gone already**, use the same steps. The plan then says that there is nothing to drop, and `apply` records the statement without running it. You can also use `npx clickbox schema accept --drop-view counts --allow-destructive`, which writes the migration too. Then remove the view from `schema/`. Both work only if the view and its internal table are both gone. If one of them still exists or is detached, or if the view was renamed, Clickbox stops, because the rows can still be there. Save the rows that you need, drop what is left yourself, and run the command again. For this check, the account also needs `SHOW TABLES` on the database and `SELECT` on `system.detached_tables`, without a row policy on `system.tables` or `system.detached_tables`. Two cases it cannot see: an internal table that someone gave another name, and a view or internal table that someone moved to a database where the account has no `SHOW TABLES`. Clickbox deletes nothing then, but it records the drop, so look for such a table first if you need the rows.

"Gone" means gone when Clickbox last looks, right before it records the drop. If someone brings the internal table back after that, for example with `UNDROP`, Clickbox no longer manages it and never touches it. Copy the rows that you need into another table, then drop the recovered one yourself. ClickHouse no longer deletes it on its own.

`schema push` and `schema restore` never drop such a view.

### If the view was dropped

If you no longer need the view or its rows, [record that it is gone](#drop-a-view-that-keeps-its-own-rows). Otherwise, get the rows back.

Dropping the view drops its internal table too. **Act quickly:** ClickHouse keeps a dropped table for a few minutes, 8 by default. It cannot bring back the view, but it can bring back the internal table with the rows. Run these steps on the target, with the name of your view instead of `counts`.

1. Find the internal table. Its name has the UUID of the dropped view:

   ```sql
   SELECT database, table, uuid, table_dropped_time FROM system.dropped_tables WHERE table LIKE '.inner_id.%'
   ```

   If it lists several and you are not sure which one you need, bring them all back in the next step, and find out before you copy anything.

2. Bring it back with [`UNDROP`](https://clickhouse.com/docs/sql-reference/statements/undrop). ClickHouse then no longer deletes the table. If it has a TTL, that still removes old rows:

   ```sql
   UNDROP TABLE `<database>`.`<table>` UUID '<uuid>'
   ```

3. If several views were dropped, make sure that you have the right table. Views can have the same columns and similar rows, so compare the UUID in its name with the one that Clickbox recorded for the view. The last row has the latest one:

   ```sql
   SELECT recorded_at, arrayFirst(t -> t.1 = 'counts', JSONExtract(table_ids, 'Array(Tuple(String, String))')).2 AS view_uuid
   FROM clickbox.migrations
   WHERE database_name = '<database>' AND view_uuid != ''
   ORDER BY recorded_at
   ```

4. Create the view again with the same definition, without `POPULATE`. If the view exists again already, keep it, but check that it has none of the old rows, for example from `POPULATE` or a backfill. Copying would add them twice. Then copy the rows into it, once:

   ```sql
   INSERT INTO counts SELECT * FROM `<database>`.`<table>`
   ```

   Rows that arrived in the source while there was no view are in neither table.

5. Check the rows, then [accept the new identity](drift.md#replaced-tables) of the view. After that, you can drop the recovered table.

If the table is not in the list, look for the rows in a backup.

### If the internal table was replaced

The view knows its internal table by UUID. If someone swapped that table with another one, or dropped it and created one with the same name, reads of the view and inserts into its source fail. Adoption and commands such as `schema diff` then stop and name the view. Run these steps on the target, with the name of your view instead of `counts`.

1. Get the UUID that the view expects. It is the one after `TO INNER UUID`:

   ```sql
   SHOW CREATE TABLE counts SETTINGS show_table_uuid_in_table_create_query_if_not_nil = 1
   ```

2. Look for the original table with that UUID:

   ```sql
   SELECT database, name FROM system.tables WHERE uuid = '<uuid>'
   ```

   If it is not there, someone may have dropped or detached it. **Act quickly**, because ClickHouse keeps a dropped table for a few minutes only, 8 by default:

   ```sql
   SELECT database, table FROM system.dropped_tables WHERE uuid = '<uuid>'
   ```

   Look for the same UUID in this list too. It has no `WHERE`, because ClickHouse 26.3 fails with one:

   ```sql
   SELECT database, table, uuid FROM system.detached_tables
   ```

   Bring a dropped one back with [`UNDROP`](https://clickhouse.com/docs/sql-reference/statements/undrop), and a detached one with `ATTACH`. If its name is taken, rename the table that has it first.

   ```sql
   UNDROP TABLE `<database>`.`<table>` UUID '<uuid>'
   ```

   ```sql
   ATTACH TABLE `<database>`.`<table>`
   ```

3. If the table now has another name than `.inner_id.<uuid of the view>`, swap it back with `EXCHANGE TABLES`, or rename it if no table has that name.

If it is in none of the lists, first check that your account may see all tables. Then look for the rows in a backup before you create the view again, because a new view starts empty.

### If the view and its internal table have different columns

If someone changed the columns of the internal table, the view still has the old ones. Adoption and later commands such as `schema diff` then stop and name the view. They show neither the columns nor the query, because both can contain values from the query. The output of these steps can contain them too, so check it before you share it.

Run the steps on the target, with the name of your view instead of `counts`.

1. Compare the columns:

   ```sql
   SELECT position, table = 'counts' AS in_view, name, type
   FROM system.columns
   WHERE database = currentDatabase()
     AND (table = 'counts' OR table = (
       SELECT concat('.inner_id.', toString(uuid))
       FROM system.tables
       WHERE database = currentDatabase() AND name = 'counts'
     ))
   ORDER BY position, in_view
   ```

2. Read the query of the view:

   ```sql
   SELECT as_select
   FROM system.tables
   WHERE database = currentDatabase() AND name = 'counts'
   ```

3. If the internal table has every column of the view, set the same query again:

   ```sql
   ALTER TABLE counts MODIFY QUERY <the query from step 2>
   ```

   The view then has the columns of the internal table. This works for columns that were added, moved or given another type. The stored rows stay as they are, and only rows that arrive later go through the query again. Queries that read the view get the other columns.

If a column of the view is gone from the internal table, ClickHouse refuses that statement. Create a new view with `TO` instead.

## Dictionaries

Adoption includes [dictionaries](migration-reference.md#dictionaries). It does not load or change them. If you use `--table`, also select the table that a dictionary reads, and every dictionary that a default or a view uses. If one is missing, the error names it.

**Check the SQL before you commit it.** Clickbox cannot recognise a password in a `COMMENT`, the default of an attribute or a `WHERE`.

Clickbox refuses a dictionary with inline credentials, or with something else that it does not support, and does not show its definition. To adopt it, put its address and credentials in a [named collection](https://clickhouse.com/docs/operations/named-collections), create it again with that collection and adopt again. It also refuses a dictionary that reads a view, another dictionary or a table that you do not manage. Select the other objects with `--table` then, and leave out what uses that dictionary.

A default can look up a key that is the same for every row, such as `dictGet('countries', 'name', 'NL')`. Clickbox adopts it, but `migrate apply` refuses to create such a table in an empty database, because that would need the rows of the dictionary. See [using a dictionary](migration-reference.md#dictionaries).

## Tables you do not manage

Capture a table another team or tool owns as a read-only contract so your queries and views can reference it offline.

```sh
npx clickbox schema pull --external --table upstream
```

The definition is written to `external/<table>.sql`. If that file already has a different definition, nothing is written until you repeat the command with the `--confirm <token>` that it prints. Your Git diff then shows the change. Clickbox never generates deployment DDL for external objects, and unrelated objects stay outside every comparison.

The table can be [replicated](migration-reference.md#tables-that-views-read), on servers that you run yourself.
