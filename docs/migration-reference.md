# Migration reference

The SQL that migrations accept, how Clickbox behaves on ClickHouse Cloud, and what it records on your database. For everyday use, start with [migrations](migrations.md).

## Supported SQL

Hand-written and generated migrations follow the same admission rules. Both the offline check and deployment validate the whole migration before running anything. A refusal names the clauses that are not supported and the columns that use them, for example `Not supported: SETTINGS (storage_policy), TTL TO VOLUME (cold)`.

- **New tables.** `CREATE TABLE` with a column list, on `MergeTree`, `ReplacingMergeTree`, `SummingMergeTree`, `AggregatingMergeTree`, `CollapsingMergeTree`, `VersionedCollapsingMergeTree` or `Memory`. See [table clauses](#table-clauses).
- **Changes to existing tables.** Column additions, drops and renames, index and projection additions and drops, projections of stored rows, TTL, setting, codec and comment changes, new queries and schedules for materialized views, literal defaults and integer widening. A literal default can also replace a default that is an expression, or the default can be removed. An added column can use everything that a column in a new table can, except `COLLATE` and `PRIMARY KEY`. See [added columns](#added-columns), [drops with `IF EXISTS`](#drops-with-if-exists), [several changes in one statement](#several-changes-in-one-statement), [waiting for a change](#waiting-for-a-change), [indexes](#indexes), [projections](#projections), [TTLs](#ttls), [settings](#settings), [codecs and comments](#codecs-and-comments), [view queries](#changing-a-view) and [schedules](#views-with-a-schedule). A changed default must be a quoted string for `String`, or an in-range decimal integer for the signed and unsigned 8, 16, 32 and 64-bit types. Clickbox cannot yet change the expression of a computed column, or the constraints of an existing table. `migrate generate` names the clause it cannot change.
- **Swapping two tables.** `EXCHANGE TABLES a AND b`, in a hand-written migration. See [swapping two tables](#swapping-two-tables).
- **Integer widening.** Same signedness only, on ordinary non-key MergeTree columns. Keep the default unchanged while widening and change it separately. Use a replacement column and a verified backfill for other conversions.
- **Ordinary views.** `CREATE VIEW`, `CREATE OR REPLACE VIEW` and `DROP VIEW`. See [ordinary views](#ordinary-views).
- **Materialized views.** Incremental materialized views, and views with `REFRESH`, all with an explicit `TO` destination. Adoption can also take over [one without](existing-database.md#materialized-views-without-a-to-table). See [view queries](#view-queries), [views with a schedule](#views-with-a-schedule) and [views that replace their table](#views-that-replace-their-table). They can say [who runs them](#who-runs-a-materialized-view).
- **Dictionaries.** `CREATE DICTIONARY` in a migration or in `schema/`, and `CREATE OR REPLACE DICTIONARY` and `DROP DICTIONARY` in a migration. See [dictionaries](#dictionaries).
- **Data.** `INSERT … VALUES` with literal rows, for seed data.
- **Replication.** `ReplicatedMergeTree` and its variants, in a `Replicated` database on servers that you run yourself. Clickbox refuses distributed DDL such as `ON CLUSTER`. See [replicated tables](#replicated-tables). On [ClickHouse Cloud](#clickhouse-cloud), write the plain engines.

### Table clauses

A `CREATE TABLE` can use any of these:

- `DEFAULT`, `MATERIALIZED`, `ALIAS` and `EPHEMERAL` columns, with expressions
- column and table comments, codecs, statistics, column settings and column TTLs
- indexes, projections and constraints
- `ORDER BY`, `PRIMARY KEY`, `PARTITION BY` and `SAMPLE BY` expressions
- table TTLs, including `WHERE`, `GROUP BY … SET` and `RECOMPRESS`
- `SETTINGS`

A migration may not reach outside its database, so Clickbox refuses:

- settings that choose where data is kept or how servers share it: `disk`, `table_disk`, `storage_policy`, `search_orphaned_parts_disks` and settings whose names start with `remote_fs_` or mention zero-copy replication or ZooKeeper
- `TTL … TO DISK` and `TTL … TO VOLUME`
- `INTO OUTFILE`
- functions that read files, URLs, other servers or the server's configuration, such as `file()`, `regionToName()` and `getServerSetting()`. A column default can [use a dictionary](#dictionaries) that a migration creates. Functions that identify the server or the query, such as `hostName()` and `version()`, are allowed
- subqueries, and a table or column name after `IN`
- `UUID`, `UNIQUE KEY`, `AS SELECT`, `AS table` and `CLONE AS`

Window functions, and `*` outside a projection, are refused too. ClickHouse can create a constraint that uses one, and then refuse every insert.

Clickbox also refuses a number in a column's `DEFAULT` that does not fit its integer type, such as `UInt8 DEFAULT 256`. ClickHouse accepts it and stores a different number. This includes numbers inside an array, tuple or map, even beside an expression, such as `(256, id)`. If a literal is written in a way Clickbox cannot read exactly, such as `-(-128)` or `'\x32'`, it asks for a plain literal instead. In a 128-bit or 256-bit column, put numbers of 2^64 or more in single quotes, such as `Int128 DEFAULT '1000000000000000000000'`. Without quotes, ClickHouse can store a slightly different number.

A `JSON` column can have parameters, such as `JSON(max_dynamic_paths = 8, user.id UInt64, SKIP debug)`. Clickbox does not change the parameters of an existing column, because ClickHouse can lose data. A new `SKIP` deletes the stored values of that path, and a new type for a path makes the column unreadable if a stored value does not fit. Create a new table and copy the rows with a [backfill](backfills.md) instead.

A TTL deletes rows. Creating a table with one needs no approval, because the table is empty.

ClickHouse refuses to drop a column that another clause uses, or to rename one that a projection uses. `SELECT *` in a projection uses every column for this purpose. Clickbox reports this offline and names the clause, for example `Column events.total is used by INDEX totals`. Clickbox also refuses to widen a column that another column's expression, a TTL, a constraint, a projection or an expression in an index uses, because the expression can then return something else or make inserts fail. The type and default of a computed or `EPHEMERAL` column cannot change.

### Added columns

`ADD COLUMN` accepts a default, `MATERIALIZED`, `ALIAS` or `EPHEMERAL` expression, a comment, a codec, statistics, settings and a TTL. The limits on [table clauses](#table-clauses) apply here too.

Adding a column does not rewrite the rows that are already stored. When you read an old row, ClickHouse computes the value of a `DEFAULT` or `MATERIALIZED` column from its expression. An expression such as `now()` or `rand()` can therefore return something else on each read until the row's part is merged.

A column can only use columns that already exist. If you add several that use each other, `migrate generate` puts them in the right order.

Adding a column with a TTL needs [approval](migrations.md#confirm-destructive-changes) with `--confirm`, because ClickHouse replaces expired values with the column's default, or its type's default if it has none. A table that the same migration created without `IF NOT EXISTS` needs none.

### Drops with `IF EXISTS`

`DROP TABLE`, `DROP VIEW` and `ALTER TABLE … DROP COLUMN` accept `IF EXISTS`. If your migrations created the object, the statement is checked and approved like any other drop.

If they did not, there is nothing to drop. `migrate plan` says so, no approval is needed, and Clickbox records the statement without sending it to the server. This lets a migration start with `DROP TABLE IF EXISTS events` before it creates `events`. If the server has a table, view or column of that name that no migration created, Clickbox stops and leaves it alone. To see it, the deploying account needs `SHOW TABLES` on that name, or `SHOW COLUMNS` for a column.

ClickHouse also drops a materialized view with `DROP TABLE`. Clickbox refuses that. Use `DROP VIEW`. For a `Nested` column, ClickHouse ignores `DROP COLUMN IF EXISTS` and keeps every field, so Clickbox refuses that too. Leave out `IF EXISTS`.

### Several changes in one statement

One `ALTER TABLE` can make several of the supported changes:

```sql
ALTER TABLE events
  ADD COLUMN country String AFTER id,
  RENAME COLUMN url TO address,
  DROP COLUMN payload;
```

ClickHouse checks every change before it makes any, so if it rejects one, the table stays as it was. Clickbox sends the statement as you wrote it, records it once and approves it as a whole. If one change needs [approval](migrations.md#confirm-destructive-changes), the statement does. After a lost connection, [`migrate resolve`](recovery.md) accepts the statement only if every change is there.

Put `MODIFY SETTING` or `RESET SETTING` last, because ClickHouse reads the rest of the statement as settings. These need a statement of their own:

- a TTL, or a new column with one, because the order of the changes can decide which rows are deleted
- a new column type, because converting the stored rows can fail after the table has changed
- a setting of a `Memory` table, because it can delete rows
- a second change to the same column, index or projection
- `DROP COLUMN IF EXISTS` of a column that does not exist
- `MODIFY QUERY` and `MODIFY REFRESH`
- `MATERIALIZE PROJECTION` and `CLEAR PROJECTION`

`migrate generate` writes one change in each statement.

### Waiting for a change

Any supported `ALTER TABLE`, except `MODIFY QUERY` and `MODIFY REFRESH`, can end in `alter_sync`, `mutations_sync` or both:

```sql
ALTER TABLE events DROP COLUMN payload SETTINGS alter_sync = 2, mutations_sync = 2;
```

With `1` ClickHouse waits for the server that runs the statement, and with `2` for all replicas. Clickbox refuses `0`, because ClickHouse would then answer before the change is finished, and it refuses every other setting here.

If the account has `alter_sync = 0`, Clickbox sends `alter_sync = 1` with every `DROP COLUMN`, `RENAME COLUMN`, `DROP INDEX` and `DROP PROJECTION` that does not set it. If the account may not change the setting, Clickbox stops before it sends the statement. Allow the account to set `alter_sync` to 1, or set 1 in its settings profile.

`MATERIALIZE PROJECTION` and `CLEAR PROJECTION` always wait for one server only. Clickbox sends `mutations_sync = 1` with both, and `alter_sync = 1` with `CLEAR PROJECTION`, whatever the account has. It refuses `2` in the statement. If the account may not change these settings, the statement does not run.

### Using a dropped name again

ClickHouse deletes the files of a dropped column, index or projection in the background. Until they are gone, a new index with the same name can hide rows, and a new projection can give wrong results. If the deletion was stopped, a new column with the same name shows the old values. So before Clickbox adds a column, an index or a projection, it checks that the server has no old files that the new one could read, and stops if it finds some. See [a stopped cleanup](recovery.md#a-stopped-cleanup).

For a table with rows, the check reads system tables. Without these grants, Clickbox stops and names what is missing. If no migration used the name before, it only prints a warning, because then there are old files only if someone made a change by hand:

| Statement | Grant `SELECT` on |
| --- | --- |
| `ADD COLUMN` with a name that was used before, and `migrate resolve` for a drop or a rename | `system.mutations` and `system.parts_columns` |
| `ADD INDEX` with a name that was used before, and `migrate resolve` for a drop | `system.mutations`, `system.parts` and `system.data_skipping_indices` |
| `ADD PROJECTION` with a name that was used before, and `migrate resolve` for a drop | `system.mutations` and `system.parts` |

The account must also see all rows of these tables, without a row policy. `schema push` and `schema restore` do not know which names were used before, so they need these grants for every column, index and projection that they add to a table with rows.

After a restart of the server, ClickHouse no longer reports old files of a projection. So if an earlier run dropped a projection and the table has rows or is replicated, `migrate plan` and `migrate apply` print a note when a migration adds the name again. On a table that is not replicated, the note is left out if the same run also clears the projection after it adds it. The previews of `schema push` and `schema restore` print it too, but only for names that a migration dropped. See [old files of a projection](recovery.md#old-files-of-a-projection).

### Swapping two tables

`EXCHANGE TABLES` swaps the names of two tables in one step. Use it to put a rebuilt table in place of the original:

```sql
EXCHANGE TABLES events AND events_new;
RENAME TABLE events_new TO events_old;
```

After this, `events` is the rebuilt table and `events_old` holds the original rows. Queries, views and grants follow the names, so they use the rebuilt table at once. `migrate generate` never writes this statement. To change the keys of a `MergeTree` table, let [`rebuild create`](rebuilds.md) write the migration, and `rebuild run` copy and compare the rows. The rest of this section applies to both, except where it says otherwise.

**Writes.** Pause writes to both tables before you copy the rows, and keep them paused until the swap has succeeded. An `INSERT` that is already running during the swap ends up in the original table. Only in a [rebuild](rebuilds.md) does Clickbox copy the rows and compare the two tables.

**Approval.** The swap always needs `--confirm`. The approval covers both tables, and the statement does not run if either was replaced after the plan.

**What Clickbox checks.** Your migrations must have created or adopted both tables, and neither can use the `Memory` engine. If a managed view reads or writes either one, both need the same columns with the same types and defaults, in the same order, and the same constraints. The sorting key, partition key and engine can differ, unless the view's query uses `FINAL`, `SAMPLE` or a virtual column such as `_partition_id`. Otherwise, drop the view first and create it again after the swap, while writes are paused. A table that a view with `REFRESH` replaces cannot be swapped.

**Objects Clickbox does not manage.** `plan` and `apply` stop if any of them uses either table, or if Clickbox cannot tell, and name it. This covers every database that your account can see, except `system`. Drop it before the swap and create it again afterwards, while writes are paused. You can [adopt](existing-database.md) a supported materialized view instead. A `Buffer`, `Merge`, `Distributed` or `Alias` table cannot be adopted. Adopting a dictionary does not help, because Clickbox also refuses to swap a table that a dictionary in your migrations reads. Between the drop and the recreate, the object does not exist, so every query that uses it fails. This includes applications and dashboards that read an ordinary view. Save its definition with `SHOW CREATE` first, and plan for that gap.

**Two deploys after a refreshing view.** If a view with `REFRESH` but without `APPEND` still replaces one of the tables on your target, you cannot drop the view and swap the table in the same `apply`. Every refresh gives the table a new UUID, so the approval cannot cover it. Deploy the migration that drops the view first. Then add the migration with the swap, and plan again. A new database, where all migrations run at once, does not need this.

**Two deploys at once.** Run one `migrate apply` at a time. If two start the same swap, at most one sends it, even if the migration has another name in one of them. The other stops, records that it sent nothing and says so. It also stops if another `apply` ran any other statement since it started. If both stop, neither sent it. Run `migrate plan` and `migrate apply` again.

**Backfills.** A migration can [wait for a backfill](backfills.md) that fills the new table and then swap it. No swap runs while any other backfill of the project has started and is not verified, whatever tables it uses, because a view can carry its rows to other tables. Finish and verify it first. The same goes for a verified backfill whose history shows two inserts of the same batch, or one without an outcome, because it can have written rows twice. `backfill status` then says `blocked`. If you no longer need the backfill and neither swapped table holds a part of its rows or rows twice, delete `backfills/<job>`. A later migration cannot wait for a job whose tables were swapped after it ran, because they are no longer the ones it copied between.

If an unverified backfill has no files where you run `migrate plan`, for example because you deleted them or it was started from another branch, `plan` names it and the approval covers it. Before you approve, check that neither table holds a part of its rows or rows twice, and that it is not running anywhere. If another such backfill starts later, the token is no longer valid.

A swap and a backfill that overlap also look for each other before they change anything. The one that sees the other stops and sends nothing, and sometimes both do. A backfill that stalls and wakes up after the swap sends nothing more. If both stop, run the backfill until it is verified, then plan the swap again. Two cases are not covered:

- an older version of Clickbox, which does not look for the other side, so use the same version everywhere
- a backfill of a project with another ID that uses the same database

Some settings of a ClickHouse user, such as `limit` or `result_overflow_mode = 'break'`, cut results short without an error, and these checks could then miss something. While a swap is pending, `migrate plan` and `migrate apply` set safe values for them. If the server doesn't allow that, both commands stop before the first statement, and the error names the values to set for your user.

**Where it works.** The database must use the `Atomic` engine, so ClickHouse Cloud is not supported. The deploying account needs `SELECT`, `INSERT`, `CREATE TABLE` and `DROP TABLE` on both names.

**Undo.** `migrate revert` refuses a migration that contains a swap. Rows written since then are only in the new table, and a second swap would hide them. If you need the original table back, pause writes, compare both tables and write a new migration.

If the connection drops during the swap, see [recovery](recovery.md#recover-from-a-lost-table-swap).

### Indexes

`ALTER TABLE … ADD INDEX`, with `IF NOT EXISTS`, `FIRST` or `AFTER`, and `ALTER TABLE … DROP INDEX`, with `IF EXISTS`, are supported. `migrate generate` replaces an index whose definition changed: it drops the old one and adds the new one. If you rename a column, its indexes follow by themselves.

With `IF EXISTS` or `IF NOT EXISTS`, a statement can have nothing to change. `migrate plan` says so, and Clickbox records the statement without sending it to the server.

A new index covers only rows that are inserted or merged later. To index the rows that are already stored, run `ALTER TABLE … MATERIALIZE INDEX` yourself. It reads the whole table, so Clickbox does not accept it in a migration. Dropping an index loses no rows and needs no approval, but queries that relied on it may be slower.

### Projections

`ALTER TABLE … ADD PROJECTION`, with `IF NOT EXISTS`, `FIRST` or `AFTER`, and `ALTER TABLE … DROP PROJECTION`, with `IF EXISTS`, are supported on tables of the `MergeTree` family:

```sql
ALTER TABLE events ADD PROJECTION by_user (SELECT * ORDER BY user_id);
```

`migrate generate` replaces a projection whose definition changed: it drops the old one and adds the new one. It does the same for a projection that moves to another position in the table. ClickHouse does not rename a column that a projection uses, so `migrate generate` also drops such a projection before the rename and adds it again afterwards.

With `IF EXISTS` or `IF NOT EXISTS`, a statement can have nothing to change. `migrate plan` says so, and Clickbox records the statement without sending it to the server.

**Rows that are already stored.** A new projection covers only rows that are inserted later. A merge does not build it for the others, unless the table sets `materialize_projections_on_merge`. Queries are right either way. Dropping a projection loses no rows and needs no approval, but queries that relied on it may be slower.

To build the projection for the stored rows, write this statement in a migration. `migrate generate` never writes it:

```sql
ALTER TABLE events MATERIALIZE PROJECTION by_user;
```

It changes no rows, but it can read the whole table and take hours, so it always needs [approval](migrations.md#confirm-destructive-changes). It also needs free disk space for the projection, and for up to twice its size while ClickHouse builds it. `migrate plan` shows how many rows the table has before the run, and how large it is. It leaves this out if the same run creates, renames or swaps the table, inserts rows, creates or changes a materialized view, or waits for a backfill.

`migrate apply` waits until ClickHouse has finished. For a [replicated table](#replicated-tables), it waits for every replica. See [projections of stored rows](recovery.md#projections-of-stored-rows) for how to check them, and for what happens if the connection drops, or if the statement fails or is stopped.

Clickbox checks the name of the projection, because ClickHouse accepts a wrong one and does nothing. `IN PARTITION` is not supported, and neither is a table with `deduplicate_merge_projection_mode = 'ignore'`, because queries could then return wrong results. The account needs `SELECT` on `system.mutations` and `system.projections`. `migrate revert` cannot undo the statement, because it changes no definition.

**Deleting the stored data.** `ALTER TABLE events CLEAR PROJECTION by_user` deletes what is stored of a projection and keeps its definition. It needs no approval, but queries may be slower until the projection is built again. Use it to undo `MATERIALIZE PROJECTION`, or to remove [old files](recovery.md#old-files-of-a-projection) of a projection with the same name. Write it before `MATERIALIZE PROJECTION`, because it also deletes what that statement built. `migrate plan` warns if it comes after it. It needs `ALTER CLEAR PROJECTION` on the table, which is another privilege than the `ALTER MATERIALIZE PROJECTION` that `MATERIALIZE PROJECTION` needs. Both also need the two `SELECT` grants above. It cannot have `IN PARTITION` either. Unlike `MATERIALIZE PROJECTION`, it also works with `deduplicate_merge_projection_mode = 'ignore'`. `migrate revert` leaves it out too.

**`DELETE FROM`.** By default, ClickHouse refuses `DELETE FROM` on a table with a projection. So adding the first projection to an existing table needs [approval](migrations.md#confirm-destructive-changes). To keep `DELETE FROM` working, set `lightweight_mutation_projection_mode` before you add the projection. Then no approval is needed:

- `'rebuild'` builds the projection again for the parts that the delete changes.
- `'drop'` removes the projection from those parts.

`migrate plan` also warns if a [swap](#swapping-two-tables) gives a table its first projection.

**Engines that remove or combine rows.** On an engine such as `ReplacingMergeTree`, ClickHouse accepts a projection only if the table sets `deduplicate_merge_projection_mode`. Clickbox reports this offline:

```sql
ALTER TABLE users MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild';
```

`'rebuild'` builds the projection again in every merge. `'drop'` leaves it out of the merged part. With `'ignore'`, the projection can keep rows that a merge removed, and queries then return wrong results. So Clickbox refuses `ADD PROJECTION` on a table with `'ignore'`, and `migrate generate` does not write a table that has both. In other statements, `migrate plan` only warns about it, so existing migrations still work.

**Older servers.** ClickHouse 26.3 cannot read `WHERE` in a projection. `migrate plan` warns if the target is too old for it.

### TTLs

These statements are supported on a table and on a column:

```sql
ALTER TABLE events MODIFY TTL at + INTERVAL 1 YEAR;
ALTER TABLE events REMOVE TTL;
ALTER TABLE events MODIFY COLUMN payload TTL at + INTERVAL 1 MONTH;
ALTER TABLE events MODIFY COLUMN payload REMOVE TTL;
```

Setting a TTL is destructive. ClickHouse applies it to the stored rows at once: it deletes rows that have expired, or replaces expired values with the column's default. This happens even if the new TTL is longer than the old one, and it rewrites the table's parts, which can take a while on a large table. `migrate generate` needs `--allow-destructive`, and `migrate apply` needs [approval](migrations.md#confirm-destructive-changes) unless the same migration created the table. Removing a TTL needs neither, but rows and values that have expired stay deleted.

Setting one TTL makes ClickHouse apply every TTL of the table. If you change several, remove the old ones first, or an old TTL can delete rows that its replacement would keep. `migrate generate` does this for you. It refuses to change several TTLs at once if one of them reads a column that another one resets, because together they could delete more than either should.

Change the type and the TTL of a column in separate statements.

### Settings

These statements are supported, with one or more settings in each:

```sql
ALTER TABLE events MODIFY SETTING ttl_only_drop_parts = 1, merge_with_ttl_timeout = 3600;
ALTER TABLE events RESET SETTING ttl_only_drop_parts;
```

Changing a setting of a `MergeTree` table does not rewrite stored rows and needs no approval. A migration must have created the table. A setting that you remove from `schema/` is reset, so the table uses the server's default again. If a migration changes both the settings and a TTL, `migrate generate` removes the old TTL first, because settings such as `ttl_only_drop_parts` decide what it deletes.

Some settings can only be set when a table is created, such as `index_granularity` and `enable_block_number_column`. Clickbox names them and refuses the change. It also refuses the settings listed under [table clauses](#table-clauses), and `= DEFAULT`, which ClickHouse ignores here. Use `RESET SETTING` instead.

Changing any setting of a `Memory` table makes ClickHouse apply the table's limits, such as `max_rows_to_keep`, and delete the rows beyond them. This can empty the table, even if you only change `compress`. It is therefore destructive: `migrate generate` needs `--allow-destructive`, and `migrate apply` needs [approval](migrations.md#confirm-destructive-changes) unless the same migration created the table. ClickHouse cannot reset the settings of a `Memory` table.

### Codecs and comments

These statements are supported:

```sql
ALTER TABLE events MODIFY COLUMN payload CODEC(ZSTD(3));
ALTER TABLE events MODIFY COLUMN payload REMOVE CODEC;
ALTER TABLE events COMMENT COLUMN payload 'Raw request body';
ALTER TABLE events MODIFY COLUMN payload REMOVE COMMENT;
ALTER TABLE events MODIFY COMMENT 'One row for each request';
```

`MODIFY COLUMN payload COMMENT '…'` also works, and you can set a codec and a comment in one statement. Leave out the column's type. ClickHouse accepts only `COMMENT COLUMN` for the `sign` or `is_deleted` column of an engine. Use an empty string to remove the comment. A migration must have created the table.

These changes delete nothing and need no approval. A new codec covers only rows that are inserted or merged later. Rows that are already stored keep their old codec until then. An encryption codec, such as `AES_128_GCM_SIV`, needs a key in the server's configuration. Clickbox cannot check for one, and without it inserts fail. Codecs that ClickHouse marks as experimental or beta are not supported.

### View queries

The query of a materialized view can use expressions, aggregate and window functions, `WITH`, subqueries, joins and `ARRAY JOIN`. The first table in its outermost `FROM`, or in the subquery or `WITH` query it reads there, is the source: ClickHouse runs the view when rows are inserted into that table. The other tables are only read.

Clickbox refuses:

- `POPULATE`, and views without a `TO` table, except [those from adoption](existing-database.md#materialized-views-without-a-to-table)
- `UNION` as the outermost query
- `INTERSECT`, `EXCEPT`, `FINAL`, `SAMPLE` and `PREWHERE` in the outermost query, or in a subquery or `WITH` that the view reads first. ClickHouse refuses these, and accepts them elsewhere, such as after `IN`
- `FINAL`, `SAMPLE`, `PREWHERE` and virtual columns such as `_part` anywhere the view reads its source table again. There the view sees the inserted rows, not the stored table, so ClickHouse can create the view and then refuse every insert. To read a virtual column of another table, write the table name before it, as in `lookup._part`
- `WITH RECURSIVE`, `SETTINGS`, `COLUMNS(…)` or `SELECT *` with `EXCEPT`, `REPLACE` or `APPLY` anywhere in the query
- an `EPHEMERAL` column, or an `ALIAS` column computed from one. ClickHouse can create the view and then refuse inserts. Read a `MATERIALIZED` or `DEFAULT` column computed from it instead
- a result that ClickHouse cannot convert to the type of the `TO` column, such as an array for a `UInt32`. A conversion that depends on the values, such as text to a number, is accepted
- a table, column or alias after `IN`. Write a subquery, such as `IN (SELECT id FROM lookup)`, or the name of a `WITH` query
- table functions, and the functions that a table definition may not use
- database qualifiers: name tables in the target database without one
- a view that writes into its own source table, directly or through other views. ClickHouse creates it and then refuses every insert
- a view that reads from another materialized view, or writes into one: name the table that view writes into

ClickHouse can create some of these views and then refuse every insert into the source table: those that read an `EPHEMERAL` column, use the source table's stored rows, return a type it cannot convert, or write into their own source. `migrate check` looks for them among the views that exist after the last migration, and `migrate plan` and `migrate apply` among the pending ones. If you already applied such a view, add a migration that drops or replaces it.

Before it applies anything, Clickbox also runs pending `INSERT` statements in the embedded ClickHouse, to find a seed that fails in a view. This uses only the rows that your migrations insert, not the rows on your server. On your server, Clickbox sends each `INSERT` with `materialized_views_ignore_errors = 0`, so a view that fails is an error there too. If your account has another value and may not change it, `apply` stops before it sends anything.

`IF NOT EXISTS` is accepted on tables and views. ClickHouse would keep an existing view with a different query, so Clickbox refuses the statement if your migrations already created that name, or if an unmanaged object on the server has it.

Clickbox follows every table and column that the query uses, through joins, subqueries and `WITH`. ClickHouse lets you rename a column that a view reads, and then refuses every insert into the source table. It also lets you drop a joined table or the `TO` table. A renamed column can also take a name that the query already uses for a column of another table. ClickHouse matches what a view returns to the `TO` table by name, so a new column on either side can make the view start to write a column that had its default until then. Clickbox refuses these changes offline and names the view. It also refuses to change the type or default of a column that the view reads, even through a computed column.

You can still change the default of a `TO` column that the view does not write. Rows that the view writes later then get the new default. If the view uses `SELECT *`, Clickbox assumes that it can write any column and refuses the change.

### Changing a view

`ALTER TABLE v MODIFY QUERY SELECT …` gives a materialized view a new query. The view keeps its identity and its `TO` table, and no insert is missed while it changes. The new query follows the same rules as a new view. A migration must have created the view.

Only rows inserted later use the new query. Rows already in the `TO` table keep their old values, so `migrate plan` warns about this and `migrate apply` needs `--confirm`. To recompute them, see [backfills](backfills.md).

`migrate generate` writes this statement when the query of a view changed, and needs `--preserve-history`. ClickHouse takes the columns of the view from the new query. If the `TO` table, comment or `SQL SECURITY` also changed, or if you declare columns that ClickHouse would not take from the query, Clickbox drops the view and creates it again, which also needs `--allow-destructive`. It does the same if a view could not keep working between two of the statements, for example because two views swap their source tables. Rows inserted between the two statements do not reach the view, so pause writes first.

Every column that the query returns must exist in the `TO` table. ClickHouse checks this for a new view, but not for `MODIFY QUERY`: it then drops the values of a misspelled column on every insert, without an error. Clickbox refuses such a query. It also refuses one that leaves the view unable to write, even if a later statement in the migration would fix that. `migrate plan` and `migrate apply` also stop if an unmanaged view on the server would lead the view back to its own source table.

### Who runs a materialized view

ClickHouse can run the query of a view with the rights of one user. Write the clause after the `TO` table and the column list:

```sql
CREATE MATERIALIZED VIEW counts TO totals DEFINER = pipeline SQL SECURITY DEFINER AS
SELECT id FROM events WHERE id IN (SELECT id FROM users);
```

| Clause | Whose rights ClickHouse checks |
| --- | --- |
| None, without `REFRESH` | Whoever inserts into `events` needs `SELECT` on every table that the query reads, here `events` and `users`. Without it, their inserts fail. Nobody needs rights on `totals` |
| `DEFINER = pipeline SQL SECURITY DEFINER` | Those of `pipeline`, who needs `SELECT` on every table that the query reads and `INSERT` on `totals`. Without them, every insert into `events` fails, or every refresh |
| `DEFINER = CURRENT_USER SQL SECURITY DEFINER`, or none with `REFRESH` | The same for the account that deploys the view |
| `SQL SECURITY NONE` | Nobody's |

If the view [replaces its table](#views-that-replace-their-table), the user needs `SELECT`, `INSERT`, `CREATE TABLE` and `DROP TABLE` on the whole database. Otherwise ClickHouse refuses to create the view.

- `migrate plan` and `ci` name the user, the rights that they need and any change of the clause. Clickbox does not check these rights.
- A view that is dropped and created again without its clause loses it. Clickbox does not refuse that, unlike for [ordinary views](#ordinary-views), but `migrate plan` says what it means for your inserts, and `apply` repeats it when it asks for approval. `migrate generate` and `schema push` stop if the view in `schema/` has lost its clause. To remove it on purpose, write the migration by hand.
- `schema diff` reports a changed clause, in `--json` as `runs`. If the migration leaves the user to the deploying account, Clickbox cannot tell whether somebody chose another user on the server later, so it does not report that. It does report a change to `SQL SECURITY NONE` and, without `REFRESH`, a clause that is gone. Name the user if you want every change reported.
- If the migrations name a user and `schema/` now leaves it to the deploying account, `schema push` creates the view again for the account that pushes. While the two differ, a push by another account creates it again for that one, so the view can go back and forth between accounts. To stop that, name the user in `schema/` too, or run `migrate generate` and apply the migration.
- Before the first statement, `apply` checks that a named user exists and that your account may use the clause, as for [ordinary views](#ordinary-views). It also stops if a view without `REFRESH` has no clause and the server setting `ignore_empty_sql_security_in_create_view_query` is off, because ClickHouse would then add one.

Clickbox does not check who runs a view whose user name has escapes, such as `"de\x66ault"`, or whose column list has no types, such as `(id)`. `migrate plan` says so if it has a clause. `SQL SECURITY INVOKER` and a user with a host are not supported. To change the clause, drop the view and create it again. Rows inserted in between do not reach it, so pause writes first.

### Views with a schedule

A view with `REFRESH … APPEND TO` runs its whole query on a schedule and adds the rows to its `TO` table:

```sql
CREATE MATERIALIZED VIEW daily_totals
REFRESH EVERY 1 DAY OFFSET 2 HOUR
APPEND TO totals EMPTY AS
SELECT today() AS day, count() AS events FROM events;
```

**`EMPTY`.** Without it, ClickHouse runs the query as soon as it creates the view. `migrate plan` warns about this and `migrate apply` needs `--confirm`. With it, the view first runs at its next scheduled time. ClickHouse does not record `EMPTY`, so `migrate generate` always writes it. Remove it from the migration if the view should also run at once.

**Schedule.** `EVERY`, `AFTER`, `OFFSET`, `RANDOMIZE FOR` and `DEPENDS ON` are supported, and the settings `refresh_retries`, `refresh_retry_initial_backoff_ms` and `refresh_retry_max_backoff_ms`. `DEPENDS ON` needs `REFRESH EVERY`. ClickHouse accepts the name of a view that does not exist and then never refreshes, so every view after `DEPENDS ON` must have `REFRESH` and be managed by your migrations.

**Query.** The rules for [view queries](#view-queries) apply, except those about inserted rows: the query reads the stored tables, so it can use `FINAL`, `SAMPLE`, `PREWHERE` and virtual columns, and it can read its own `TO` table. Clickbox checks that ClickHouse can convert the result to the types of the `TO` table. It does not check whether later refreshes succeed. Look at `system.view_refreshes` for that.

**Changes.** `ALTER TABLE v MODIFY REFRESH … APPEND` and `ALTER TABLE v MODIFY QUERY …` change the view in place, and `migrate generate` writes them. Neither runs the query at once, and rows that are already stored stay as they are. Write the whole schedule, because `MODIFY REFRESH` also removes the settings and dependencies that you leave out. `migrate apply` needs `--confirm` for both.

**User.** A view with a schedule runs with the rights of the account that creates it, unless it names another user or has `SQL SECURITY NONE`. See [who runs a materialized view](#who-runs-a-materialized-view).

### Views that replace their table

Without `APPEND`, each refresh deletes all rows in the `TO` table and replaces them with the result of the query:

```sql
CREATE MATERIALIZED VIEW daily_totals
REFRESH EVERY 1 DAY
TO totals EMPTY AS
SELECT toDate(at) AS day, count() AS events FROM events GROUP BY day;
```

Everything in [views with a schedule](#views-with-a-schedule) applies, with these differences.

**Where it works.** The target database must use the `Atomic` engine, so ClickHouse Cloud is not supported. The `TO` table must exist and use an engine of the MergeTree family.

**Approval.** `EMPTY` keeps the rows only until the first refresh, so creating the view is destructive and `migrate apply` needs `--confirm`. It does not if the same migration creates the table and nothing writes to it before the view.

**Changing the table.** ClickHouse builds a new table for each refresh and then swaps it in. A change made to the old table during a refresh is lost without an error. While the view exists, Clickbox refuses every `ALTER`, `INSERT`, `DROP` and `RENAME` on its table. Drop the view, change the table and create the view again in one migration. `migrate generate` writes all three statements when the table changes:

```sql
DROP VIEW daily_totals;
ALTER TABLE totals ADD COLUMN users UInt64;
CREATE MATERIALIZED VIEW daily_totals
REFRESH EVERY 1 DAY
TO totals EMPTY AS
SELECT toDate(at) AS day, count() AS events, uniq(user_id) AS users FROM events GROUP BY day;
```

`DROP VIEW` stops a refresh that is running, and the table keeps the rows of the last one that finished. The query and the schedule can change in place with `MODIFY QUERY` and `MODIFY REFRESH`. `migrate generate` does this without `--preserve-history`, because the next refresh replaces the old results. Adding or removing `APPEND` needs `DROP VIEW` and `CREATE`. `migrate generate` needs `--allow-destructive` whenever it creates such a view on a table that already exists.

**Other views.** No other view can write to the table, because the next refresh would delete its rows. An incremental view cannot use the table as its source, because refreshed rows do not run incremental views. A view with `REFRESH` can read it. A [backfill](backfills.md) cannot read from or write to the table.

**Identity.** Every refresh gives the table a new UUID. While the view exists, Clickbox compares only the table's definition. It does not notice if someone swaps in another table with the same definition. `DROP VIEW`, or `schema accept` after someone dropped the view by hand, records the UUID that the table has then, and Clickbox checks it again from there.

### Ordinary views

An ordinary view stores a query, not rows. ClickHouse runs the query each time something reads the view.

```sql
CREATE VIEW active_users AS SELECT id, email FROM users WHERE deleted = 0;
```

Put the `CREATE VIEW` in `schema/` and run `migrate generate`, or write the migration by hand. Typed queries can read the view like a table.

A view can read tables and other ordinary views of the same database, with joins, subqueries, `WITH`, `UNION`, `FINAL`, `SETTINGS` and a `COMMENT`. You can declare its columns with `CREATE VIEW v (id UInt64) AS …`. Use the names and types that the query returns.

**Changing a view.** Use `CREATE OR REPLACE VIEW` with the whole new query. Replacing an existing view needs `--confirm`, because everything that reads the view gets the new result. `DROP VIEW` also needs it. ClickHouse has no other way to change an ordinary view.

**Columns stay as they were created.** ClickHouse saves the columns and types of a view when it creates the view, and does not update them:

- After you add a column to a table, a view with `SELECT *` does not show it until you replace the view. `migrate plan` names these views.
- After you widen a column from `UInt8` to `UInt32`, the view still returns `UInt8`, so ClickHouse reads 100000 as 160 without an error. Clickbox refuses a migration that leaves a view like this. Replace every view that returns the column in the same migration, after the `ALTER`. If one view reads another, replace the one that is read first.

Replacing a view can also change what another view returns, if the new query returns its columns in another order or has new ones. For example, `UNION ALL SELECT * FROM v` matches columns by position. Clickbox then asks you to replace the other view in the same migration too.

**Types that depend on a server setting.** Some settings change the types that a query returns. For example, `toStartOfMonth` returns `Date32` instead of `Date` with `enable_extended_results_for_datetime_functions = 1`. The offline checks use the default settings, so `migrate plan` and `migrate apply` also ask the target. If a migration replaces a view or changes the type of a column, and a view that reads it would keep outdated types there, they stop before the first statement and name the view. Replace that view in the same migration, after the change. If a later migration waits for a backfill, a replacement after that point is too late, because `apply` can stop there. They also stop if a view declares other types in its column list than its query returns there. `migrate generate` works offline and cannot add this statement for you.

In some cases the target cannot tell before the migration has run, for example if a view reads a new or changed table with `FINAL`, or uses `SELECT *` on one with an `ALIAS` or `MATERIALIZED` column, or if it has a subquery that gives one value, such as `(SELECT max(id) FROM t)`, or if it sets `compatibility` to a version before 21.2 in its own `SETTINGS`. The plan then has a warning, and `apply` looks again after the last statement. If a view has outdated types then, `apply` fails and names it, although all statements have run. Replace the view in a new migration. Until you do, every `apply` names it again. It may also refuse other migrations until then, because it cannot tell whether someone changed the view by hand. This second check needs `SELECT` on what the view reads. Without it, `apply` does not report outdated types.

Until the last of these statements has run, the views can return wrong values, so stop reading them during the migration.

**Generated changes.** `migrate generate` writes the statements above for you, in an order that works:

- It replaces a view after the changes to the tables and views that it reads, and before the views that read it. This includes views whose files you did not edit, such as one that returns a widened column or uses `SELECT *` on a table with a new column.
- If a view stands in the way of a change, such as a dropped column, it drops the view first and creates it again afterwards. Queries on the view fail in between.
- It never drops a view only because its file is gone. Pass `--drop-view active_users`. A view with a new name is a new view, so pass the old name.
- It does not turn a view into a table or a table into a view. Use a new name.

If a view in `schema/` can no longer work, such as one that reads a dropped column, `generate` names it and stops.

**Changing what a view reads.** Clickbox refuses to rename or drop a table, view or column that a managed view reads, or to add a column that changes the meaning of its query. `migrate generate` handles this. In a hand-written migration, drop the view first and create it again afterwards, or replace it with a query that does not need the object.

**Tables with the same name.** `CREATE OR REPLACE VIEW` deletes a table or materialized view that has this name, with all its rows and without a warning. Clickbox refuses this offline and in `migrate plan`, and looks at the target again right before it sends the statement. It does this for every statement that creates an ordinary view, and needs `SHOW TABLES` for that. It stops unless it finds the same view as in the plan, or nothing if the view is new. ClickHouse cannot make this check part of the statement, so a table that someone creates under this name in the moment between the check and the statement is still lost. Do not create tables by hand under the name of a view during a deployment. A plain `CREATE VIEW` does not have this risk. `CREATE VIEW IF NOT EXISTS` keeps whatever someone creates in that moment. If that is a table or a materialized view, `apply` stops before the next statement. If it is another ordinary view, `apply` stops at the end, because the schema differs from your migrations, unless a later statement in the same run replaces or drops that view. `DROP VIEW` gets the same check, also for a materialized view, because it deletes any view that has the name. A materialized view without a `TO` table loses its rows then, so Clickbox stops if it finds one where the plan expected a `TO` table, and [checks the internal table](existing-database.md#drop-a-view-that-keeps-its-own-rows) of one that you approved. Here too, the same moment remains between the check and the statement. `CREATE OR REPLACE VIEW` needs a database that gives views a UUID, so not one with the `Ordinary` engine. In such a database, Clickbox checks only the kind of view before `DROP VIEW`, and that a materialized view has a `TO` table, so it cannot tell the planned view from another one of the same kind and name.

If the connection drops during `CREATE OR REPLACE VIEW`, see [recovery](recovery.md#recover-from-a-lost-view-replacement).

**Who runs the view.** ClickHouse checks the rights of whoever reads the view, unless the view says otherwise. Write it in one of three ways, right after the name and the column list:

```sql
CREATE VIEW public_users DEFINER = reporting SQL SECURITY DEFINER AS SELECT id FROM users;
```

| Clause | Whose rights ClickHouse checks on the tables |
| --- | --- |
| None, or `SQL SECURITY INVOKER` | Those of whoever reads the view |
| `DEFINER = reporting SQL SECURITY DEFINER` | Those of the user `reporting`. Everyone who may read the view gets its rows |
| `SQL SECURITY NONE` | Nobody's. Everyone who may read the view gets its rows |

This decides who can read what, so Clickbox never changes it silently:

- `CREATE OR REPLACE VIEW` without a clause removes the one that the view had, and ClickHouse says nothing. Clickbox refuses that offline, also for a view that an earlier migration dropped. Repeat the clause, or write `SQL SECURITY INVOKER` once to remove it. `migrate generate` and `schema push` stop in the same way if the view in `schema/` has lost its clause.
- `migrate plan` and `ci` name the old and the new clause, also if you drop the view and create it again. Every change to an existing view needs [approval](migrations.md#confirm-destructive-changes), and so does this one.
- `schema diff` reports a changed clause, in `--json` as `runs`. The previews of `schema restore`, `push` and `accept` name the change.

Always name the user: Clickbox refuses `CURRENT_USER`, `SQL SECURITY DEFINER` without a name, and a user with a host. Quote a name with other characters in backticks. The name is part of the migration, so every environment needs this user, and so does every replica. Clickbox does not create users or grants, and does not notice if the rights of the user change. The user needs `SELECT` on what the view reads. The plan lists it, but does not check it.

Before the first statement, `apply` checks that the user exists, and that your account may use the clause. That needs `SET DEFINER ON reporting`, or `ALLOW SQL SECURITY NONE ON *.*`. If it cannot read `system.users`, it says so and leaves the check to ClickHouse. It also stops if your account has another value for `default_normal_view_sql_security` than `INVOKER`, unless it can see in `system.server_settings` that the server ignores that. Then write the clause in every view.

To change the clause, replace the view. `ALTER TABLE … MODIFY SQL SECURITY` is not supported. On ClickHouse 26.3 to 26.6, `DROP USER` may then still refuse the former definer as in use, until the server restarts.

**Views that Clickbox does not manage.** `plan` and `apply` stop before a view is dropped or replaced if an unmanaged object reads it, as described in [checks on dependent objects](#checks-on-dependent-objects).

**Not supported.** Clickbox refuses these and names them:

- query parameters, such as `{id:UInt64}`
- table functions, such as `merge()`, `remote()` or `numbers()`, and functions that read a table by name, such as `joinGet`. A view can [use a dictionary](#dictionaries) that a migration creates
- names in another database, `WITH RECURSIVE`, and column names without types, as in `CREATE VIEW v (id) AS …`
- `IN` followed by a table name. Write `IN (SELECT id FROM users)`
- reading a materialized view by its name. Read its `TO` table. A [view without one](existing-database.md#materialized-views-without-a-to-table) can be read by its name
- a materialized view that uses an ordinary view. ClickHouse does not run it when rows arrive in the tables behind the view

`migrate adopt` can [take over existing views](existing-database.md#ordinary-views). If someone changed a view outside your migrations, see [views and drift](drift.md#ordinary-views).

### Dictionaries

A dictionary keeps rows from another place in memory, so that queries can look them up quickly. Write the statement in a file in [`schema/`](#dictionaries-in-schema), or in a migration by hand:

```sql
CREATE DICTIONARY countries (code String, name String DEFAULT '')
PRIMARY KEY code
SOURCE(CLICKHOUSE(TABLE 'country_names' USER 'dictionary_reader'))
LAYOUT(COMPLEX_KEY_HASHED())
LIFETIME(MIN 300 MAX 600);
```

`DROP DICTIONARY` needs [approval](migrations.md#confirm-destructive-changes), because queries that use the dictionary then fail. To change one, [replace it](#replace-a-dictionary).

**Credentials.** Migrations are committed, so they must not hold a password. Clickbox accepts only the options below, refuses every other one, and does not repeat the refused statement in its output. Put addresses and passwords in a [named collection](https://clickhouse.com/docs/operations/named-collections) on each server:

| Source | Options |
| --- | --- |
| `CLICKHOUSE`, for a table of this database that a migration creates | `TABLE`, `NAME`, `USER`, `UPDATE_FIELD`, `UPDATE_LAG` |
| `POSTGRESQL` and `MYSQL`, with a named collection | `NAME`, `DB`, `SCHEMA`, `TABLE`, `WHERE`, `UPDATE_FIELD`, `UPDATE_LAG` |
| `HTTP`, with a named collection | `NAME`, `FORMAT` |

The account that applies the migration needs a grant for the collection, for example `GRANT NAMED COLLECTION ON crm TO deployer`. Without it, ClickHouse refuses the statement and creates nothing. Clickbox then names the missing grant, and you can apply again.

ClickHouse 26.4 to 26.7 do not check this grant, and Clickbox does not check it for them. These versions create the dictionary, so a wrong name of a collection only shows at the first lookup. A user without the grant can then also read through the collection. ClickHouse 26.3 and 26.8 refuse the statement.

For example, `SOURCE(POSTGRESQL(NAME crm TABLE 'users'))`. Clickbox cannot recognise a password in a place that is meant for something else, such as a `COMMENT`, the value of `WHERE`, the default of an attribute or an SQL comment outside `SOURCE`. Do not write one there. If a password was in a file that you committed, change the password, because it stays in the Git history.

`migrate adopt` can [take over existing dictionaries](existing-database.md#dictionaries). The database of a target can have a dictionary that Clickbox would refuse, for example one that somebody created with a password. Clickbox shows its name and not its definition, also if the server is set to show passwords.

**The source is not tested.** Creating a dictionary does not contact its source. The first query that uses it does, and fails if the address or the password is wrong. To test it, run `SYSTEM RELOAD DICTIONARY countries` after you apply the migration. Clickbox refuses that statement in a migration, because its result depends on another system.

With `SOURCE(CLICKHOUSE(…))`, the dictionary reads the table as the user in `USER` or in the named collection, and otherwise as `default` without a password. A collection can also name another server. Clickbox cannot see that, and treats `TABLE` as a table of this database.

**The table that it reads.** A dictionary can read a table that Clickbox manages, but not a view, an external table or another dictionary. Clickbox refuses to drop, rename or swap that table, and to drop, rename or change the type of a column that the dictionary has. [Replace](#replace-a-dictionary) or drop the dictionary first.

**Using it.** Column defaults (`DEFAULT`, `MATERIALIZED`, `ALIAS`, `EPHEMERAL`), views, materialized views and [typed queries](native-sql.md#dictionaries) can look values up:

```sql
ALTER TABLE orders ADD COLUMN country_name String DEFAULT dictGet('countries', 'name', country);
```

Clickbox supports `dictGet`, `dictGetOrDefault`, `dictGetOrNull`, `dictHas` and the forms with a type, such as `dictGetString`. It needs to know what you use, so in a migration:

- write the names of the dictionary and the attribute in single quotes, without the database. For several attributes, write `('name', 'region')`
- an earlier statement must create the dictionary, and it must have the attribute
- the key must depend on the row, as in `dictGet('countries', 'name', upper(country))`. If it is the same for every row, ClickHouse looks the value up when it creates the object, which would need the source. This is so for a constant, an `ALIAS` of a constant and, in a default, a column whose own default is a constant
- a default cannot use a dictionary that reads the same table, directly or through another dictionary. ClickHouse refuses that

Clickbox finds such a key when it replays your migrations in embedded ClickHouse. `migrate plan` and `migrate apply` refuse it in a statement that is not applied yet. `migrate check` cannot know what is applied, so it only warns, and `clickbox ci` shows that warning for new migrations. `clickbox check` and `clickbox dev` do not report it.

An applied statement is never refused for this, because a newer version of Clickbox can find a key that an older one did not. The same is true for the rest of a migration that is partly applied, because you can no longer edit it. ClickHouse then needs the rows again for every later change to that table. So once an applied statement needs the rows of a dictionary, Clickbox no longer checks later statements for that dictionary, until you drop it and create it again.

If your server treats a key as constant and the embedded version does not, the statement needs the source when you apply it, and fails if the source is down. If a value then gives a column another type than in the replay, `apply` stops with an error after its last statement.

Creating these objects does not load the dictionary, but every insert or query that looks something up does. If the source is down and the dictionary is not loaded, they fail. This includes an insert into a table whose materialized view uses the dictionary. `plan` warns about this. An account needs the `dictGet` privilege for a dictionary that its inserts or queries use.

If you add a column with such a default, ClickHouse looks the value up for older rows each time it reads them, until a merge stores it. So the value can still change.

Clickbox refuses to drop a dictionary that a default or a view in your migrations uses, because inserts would then fail. Remove the use first. This can be in the same migration.

**Objects that use it outside your migrations.** `plan` checks this before a dictionary is dropped, and `apply` checks it again right before the statement. Both stop if a default, a view or another table uses the dictionary, or if Clickbox cannot tell. They name that object.

**Other dictionaries.** Clickbox does not check whether a dictionary that no migration created uses the one that you drop, because its query can do that in ways that no definition shows. `plan` lists these dictionaries, also those from a configuration file of the server, and `--confirm` approves that list. If one of them uses the dropped dictionary, it can no longer reload, and returns old values or errors. Check them before you confirm.

If another dictionary appears after the plan, `apply` stops before its first statement, or right before the `DROP DICTIONARY` if it appears later. Review `migrate plan` again.

To see all of them, your account needs `SHOW TABLES` and `SHOW DICTIONARIES` on `*.*` and `SELECT` on `system.dictionaries`. Without these, `plan` says that there can be more. Clickbox also never sees queries in applications or on other servers.

**Not supported yet.** Clickbox refuses these and names them where it can:

- other sources, and the options `HOST`, `PORT`, `USER` with a remote source, `PASSWORD`, `URL`, `HEADERS`, `QUERY` and `INVALIDATE_QUERY`
- the layouts `CACHE`, `SSD_CACHE`, `DIRECT`, `REGEXP_TREE` and `POLYGON`, also with a `COMPLEX_KEY_` prefix
- `EXPRESSION` in an attribute, and `SETTINGS`
- types of several words, such as `DOUBLE PRECISION`. Use the ClickHouse name, such as `Float64`
- `IF NOT EXISTS`, `RENAME DICTIONARY` and `ON CLUSTER`
- `dictIsIn`, `dictGetHierarchy`, `dictGetAll` and similar functions, `dictGet` in an index, projection, constraint, TTL or key, and reading a dictionary as a table in a view

#### Replace a dictionary

`CREATE OR REPLACE DICTIONARY` changes a dictionary in one step, so its name always exists. Write it by hand, or [edit the file in `schema/`](#dictionaries-in-schema). It needs [approval](migrations.md#confirm-destructive-changes) and a database with the `Atomic`, `Shared` or `Replicated` engine.

- **It has to load again.** ClickHouse does not contact the source for the statement, also if the old dictionary was loaded. The next query or insert does, and fails if the source is down.
- **Stored rows do not change.** Another source, key order or attribute default can give other values from then on. Rows keep the values that were looked up when they were inserted.

ClickHouse accepts every new definition, even if inserts or queries then fail. So Clickbox compares both definitions. If a default or a view in your migrations uses the dictionary at that point, it refuses the statement if:

- an attribute that it uses is gone or has another type. After a change from `String` to `UInt64`, a plain `dictGet` still works, because ClickHouse converts the value. Functions that need a `String` fail, and so does every lookup if a value in the source does not convert
- the type of the key or the range is different, or the kind of layout: a plain key, `COMPLEX_KEY`, `RANGE_HASHED` or `IP_TRIE`. `FLAT`, `HASHED`, `SPARSE_HASHED` and `HASHED_ARRAY` are the same kind, and ClickHouse always reads their key as `UInt64`

Remove the use in an earlier statement, and add it again after the replacement. If Clickbox cannot tell which attributes something uses, it counts all of them.

If the new definition takes away one of these things, `plan` and `apply` also look for uses outside your migrations and list other dictionaries, as for `DROP DICTIONARY`. They compare types as you wrote them here, so `Int32` instead of `INT` counts too. Otherwise they do not look.

**Changes while `apply` runs.** Right before the statement, `apply` looks for uses outside your migrations again. It skips the tables and views from your migrations, because it has already checked the definitions that they have there. So do not change them by hand during a run. If someone does, and the changed object uses what the dictionary loses, Clickbox still sends the statement. `apply` then ends with "Target verification failed after apply". Until you repair the object, queries on it or inserts can fail, and rows that are inserted in between can store other values. Run `clickbox schema diff` to see what changed. [`clickbox schema restore`](drift.md#dictionaries) can bring back a view. It cannot change a column default back to an expression such as `dictGet(…)`, so do that by hand with `ALTER TABLE`.

Before a `DROP DICTIONARY`, `apply` also looks at the tables and views from your migrations, and stops if one of them has a new lookup. It does not find a view that now reads the dictionary as a table.

Clickbox replaces only the dictionary that `plan` found. If another dictionary, a table or a view has the name by then, it sends nothing. If the answer is lost, see [recover from a lost replacement](recovery.md#recover-from-a-lost-view-replacement).

#### Revert a dictionary

[`migrate revert`](recovery.md#undo-or-reorder-a-migration) takes the earlier definition from your migrations, never from the server. It undoes a replacement with `CREATE OR REPLACE DICTIONARY` and a drop with `CREATE DICTIONARY`. To undo a migration that creates a dictionary, pass `--drop-dictionary` with its name, as for a view. If a later migration uses something that the revert would take away, such as a new attribute, Clickbox refuses and names what uses it.

A revert does not change stored rows. They keep the values that were looked up while the other definition was in place.

#### Dictionaries in schema

Put `CREATE DICTIONARY` in a file there, like a table. Defaults and views in `schema/` can then use it. `migrate generate` writes the statements in an order that works: a dictionary after the table that it reads, and a table after the dictionaries that its defaults use. If no order works for all changes, it says so. Make the changes in two migrations then.

- **A removed file does not drop the dictionary.** `migrate generate`, `migrate check` and `schema push` stop. They show its statement, or name what in `schema/` still uses it. Add the statement to `schema/`, or run `migrate generate` or `schema push` with `--drop-dictionary countries`. If you wrote the `CREATE DICTIONARY` by hand, add the same statement to `schema/`.
- **To change a dictionary,** edit its file. `migrate generate` writes `CREATE OR REPLACE DICTIONARY`. A new attribute comes before the tables and views that use it, and a removed one after its last use is gone. See [replace a dictionary](#replace-a-dictionary) for what it refuses. If you also rename the table that the dictionary reads, write that migration by hand.
- **If somebody changed a dictionary outside your migrations,** see [dictionaries and drift](drift.md#dictionaries).

### Older servers

The offline check runs a newer ClickHouse than your server may have. `migrate plan` warns if the server does not know a setting that a migration sets or resets. On servers before 26.8 it also warns if a column has its `COMMENT` after its `CODEC`, or a view has its `COMMENT` after its query. Those servers also ignore `STATISTICS` and `SETTINGS` on an added column without an error. `migrate plan` warns about this, because the schema then shows drift. Other new syntax can still be rejected when you apply. A rejected `CREATE` changes nothing, and neither does `MODIFY SETTING` with a setting that the server does not know. Correct the migration and apply it again, unless an earlier statement in it already ran. See [recovery](recovery.md#recover-from-a-failed-migration).

The offline check can also be stricter than an older server. Since 26.8, ClickHouse refuses an `AggregatingMergeTree` table that has an aggregate column and also a column that is neither an aggregate nor in the sorting key. The setting that allows it, `allow_dimensions_outside_sorting_key`, does not exist in 26.3, so Clickbox cannot create or adopt such a table there.

## Checks on dependent objects

Table renames, swaps, column modifications and `CREATE OR REPLACE VIEW` need objects with non-zero UUIDs, which rules out databases that use the `Ordinary` engine. `plan` and `apply` check this before the first statement runs.

Before a statement renames or drops a table, changes, renames or drops one of its columns, or drops or replaces an ordinary view, the runner looks for objects that depend on it and that Clickbox does not manage:

- materialized views that read from it or write into it, including through a join, subquery, `WITH` or `IN`
- ordinary views, and `Buffer`, `Merge` and `Distributed` tables, that read it from any database your account can see except `system`, including through `merge()`, `cluster()` or `remote()`

Before a statement renames or drops a table, or drops or replaces an ordinary view, it also looks for these objects that use it:

- `Alias` tables, and tables made from a table function, such as `CREATE TABLE copy AS remote(…)`
- dictionaries outside your migrations that read it, including through `merge()` or in a `WHERE`
- window views
- tables with a TTL, constraint, projection or default that reads it, such as `CHECK id IN (SELECT id FROM events)`

If Clickbox cannot tell whether one of these uses the table, a rename or drop continues. Examples are a computed name, such as `concat('ev', 'ents')`, a `cluster()`, and a `remote()` or dictionary `HOST` other than `localhost` or `127.0.0.1`, which can be another server. Changes to a column do not look for them, except where the server itself lists them as dependents, because most keep working. If one of them uses the column that you rename or drop, change it yourself.

For `EXCHANGE TABLES` it looks at both tables, whether or not they look alike, and at every kind of object. This includes dictionaries, window views, `Alias` tables, tables made from a table function, such as `CREATE TABLE copy AS remote(…)`, and tables with a TTL, constraint, projection or default that reads one of the two, such as `CHECK id IN (SELECT id FROM events)`.

It also stops if it does not know the engine, table function or dictionary source of an object, or cannot read its definition or the table name in it, as with `mergeTreeIndex(currentDatabase(), concat(…))`. One such object in any database that your account can see, except `system`, stops every swap. The exception is a table that only stores rows or reads from another system, such as a `MergeTree` or `Kafka` table: if Clickbox can see its definition but cannot parse it, the swap stops only if the text contains the name of one of the two tables.

Renames, drops and swaps do not check these, so review them yourself:

- SQL functions and row policies
- objects in the `system` database
- dictionaries defined in the server's configuration files
- tables, table functions and dictionaries that read another system or run a program, such as `URL`, `MySQL`, `PostgreSQL` and `HTTP`, if they point back at the same server

See [swapping two tables](#swapping-two-tables).

Adding a column can also break a view, or change what it returns. Clickbox stops if an unmanaged view reads the table and any of these is true:

- It uses the table after `IN`, or reads it with `SELECT *` after `IN`, as a single value, on one side of a `UNION`, `INTERSECT` or `EXCEPT`, or in a subquery with a list of column aliases.
- It uses `*` in an expression, such as `tuple(*)`, `* APPLY(f)` or `ORDER BY *`, or in the select list of a query with a join, `GROUP BY` or `DISTINCT`. `count(*)` is not affected.
- It uses `SELECT *` with a position, such as `ORDER BY 2`.
- It already uses the new column's name for something else, or selects a column with that name from a joined table without an alias.

Some of these views would keep working, because that can depend on the column's type and on the other tables. One case is not checked: `SELECT * FROM merge(…)` fails if another matching table already has the new column with a type that ClickHouse cannot convert.

It stops at the first one it finds and names it. Remove that object, apply the migration, then recreate it. Grant `SHOW` for dependent objects, and review dependencies your account cannot see. If the account can see an object but not its definition, Clickbox stops and names it, because it cannot tell whether the object depends on the table.

An unmanaged view with `REFRESH` but without `APPEND` replaces its `TO` table on every refresh. ClickHouse accepts an `ALTER`, `INSERT`, `DROP` or `RENAME` on that table during a refresh, and the refresh then undoes it. While such a view exists, `plan` and `apply` refuse:

- any change or insert to its table
- a new view that writes to its table, because the next refresh deletes those rows
- an incremental view with its table as the source, because refreshed rows do not run incremental views

Drop the view first. Clickbox cannot see applications that insert into the table directly.

## ClickHouse Cloud

Migrations, drift checks, adoption and backfills work against ClickHouse Cloud. Write `ENGINE = MergeTree` as usual.

Cloud stores such tables as SharedMergeTree and reports them as `SharedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')`. Clickbox reads exactly these server-chosen arguments as the logical engine, for example `MergeTree` or `ReplacingMergeTree(ver)`. Adopted schema files and baselines keep the portable form, so one committed baseline works on Cloud and on a self-hosted server. Any other Keeper path or replica name still appears as drift or as an unsupported engine, and `migrate plan` and `migrate apply` reject migrations that name Shared or Replicated engines directly.

A Cloud service can route each request to a different replica.

- Confirmation tokens bind to the journal table's UUID, which every replica shares, and the current database. Migration and schema approvals also include the UUIDs of the managed objects, so replacing a table invalidates an earlier approval even when its definition is unchanged.
- Before the first `apply` creates the journal, tokens fall back to the server UUID. If a confirmation is reported as stale, plan again. In a project with [replicated tables](#replicated-tables), they name all replicas instead, so any server accepts them. Two environments that use the same host names and the same Keeper paths then get the same token, so give them different ones.
- Journal reads, backfill pause checks and the check that a backfill starts with an empty destination use `select_sequential_consistency = 1`, so an acknowledged write is visible from any replica.
- The single-writer rule still applies. Run one CLI process per target.

## Replicated databases

This section is about servers that you run yourself. It does not apply to ClickHouse Cloud, or to databases with the `Atomic` engine.

A database with the `Replicated` engine copies table definitions to all of its replicas. It does not copy the rows of a table with a plain engine such as `MergeTree`. Rows then exist only on the replica that received the insert. The migration history has the same problem, so another replica can report that nothing was applied. If your migrations create [replicated tables](#replicated-tables), all replicas share both, and that section applies instead of this one.

| Replicas | What Clickbox does |
| --- | --- |
| One | Works, and prints a warning. Do not add a replica. |
| Two or more, including replicas in other shards | Refuses the commands below before they change anything |
| Unknown, because the account cannot read `system.database_replicas`, or the server cannot reach Keeper | Refuses in the same way. Grant `SELECT` on that table. |

It refuses `migrate apply` with pending migrations, the first `migrate adopt --apply`, `schema push`, `restore` and `accept` with `--confirm`, and `backfill run`, `resume` and `reverify`. Other commands still work and print a warning. That includes `migrate resolve`, `backfill resolve` and `backfill pause` for a job that has started, which settle work on the replica that ran it. If the account cannot read `system.databases`, or a row policy hides the database there, Clickbox refuses too. If Clickbox cannot tell whether the server is ClickHouse Cloud, it only warns.

The same rules apply if only the [journal](configuration.md#project-configuration) is in a `Replicated` database, because its rows are the migration history. Keep the journal in an `Atomic` database. If you created the journal with a `ReplicatedMergeTree` engine yourself, Clickbox warns and continues, because it does not check yet that all replicas have the same history.

Each replica has its own history, so connect to the server that ran the work before you use `migrate resolve`, `backfill resolve` or `backfill pause`. A pause on another replica does not reach the running job.

### If you already use one

Earlier versions accepted these databases, so your rows and history may be split between replicas. Often every connection went to one server, and the others hold only empty tables. Then you can keep that server and remove the other copies:

1. Pause writes, run `SYSTEM FLUSH ASYNC INSERT QUEUE` on every server, and [back up](https://clickhouse.com/docs/operations/backup) the database on every replica. Include the [journal](configuration.md#project-configuration) and its backfill history if they are in another database.
2. Connect to each replica directly, not through a load balancer. List all tables and their engines with `SELECT name, engine FROM system.tables WHERE database = 'my_db'`, and count the rows of each one, including tables that views write to and tables that Clickbox does not manage. Then run `migrate status`, and `backfill status` for each job. Use an administrator account with `SHOW TABLES` and `SELECT` on the whole database and no row policy, because a table or row that is hidden from the account looks like a missing one. If you cannot be sure that you see everything, stop here.
3. Continue only if one replica has the complete migration and backfill history, and all of these are true for every other replica:
   - It has no rows in any table of this database, and no parts of them in `system.detached_parts`.
   - Every table in the database is a view or uses a `MergeTree` engine. Others, such as `Distributed` and `Buffer`, can hold accepted rows that a count does not show, and dropping them loses those rows.

   If not, see below.
4. On each of the other servers, run `DROP DATABASE my_db SYNC`. This removes the copy on that server only. Do not add `ON CLUSTER`, which would remove every copy.
5. On the server that you kept, check the rows again and run `migrate status`. It now warns about one replica, and `migrate apply` works. If it names another database, such as the one with your journal, follow the same steps for that one. Point your application at this server only.

If a server no longer exists, its replica still counts. First make sure that you do not need rows that only it held. Then run `SYSTEM DROP DATABASE REPLICA 'shard|replica' FROM DATABASE my_db` on the server that you keep. Its names are in `database_shard_name` and `database_replica_name` in `system.clusters`.

If several replicas hold rows, or you cannot be sure, do not remove any of them yet. Clickbox cannot combine them, and no general procedure is safe for every table, so plan the move for your own data and try it on a copy first. Take these into account:

- Equal rows on two replicas can be one event that was written twice, or two events.
- With an engine such as `ReplacingMergeTree` or `CollapsingMergeTree`, the row that survives can depend on the order of inserts, so a copied old row can replace a newer one in a later merge.
- Rows that you insert into a table also run its materialized views, so results that you copy as well are counted twice.
- `SELECT *` leaves out `MATERIALIZED` columns, and ClickHouse computes them again on insert.
- A [backfill](backfills.md) that is recorded as verified on one replica says nothing about rows that you add later.

## Replicated tables

Clickbox can create and change replicated tables on servers that you run yourself, in a database with the `Replicated` engine:

```sql
CREATE TABLE events (id UInt64, ts DateTime) ENGINE = ReplicatedMergeTree ORDER BY id;
```

Six engines work: `ReplicatedMergeTree`, and the `Replacing`, `Summing`, `Aggregating`, `Collapsing` and `VersionedCollapsing` variants. Keep arguments such as the version in `ReplicatedReplacingMergeTree(ver)`, and leave out the Keeper path and the replica name. ClickHouse then chooses them, and Clickbox reads only tables that have ClickHouse's default ones, `'/clickhouse/tables/{uuid}/{shard}'` and `'{replica}'`.

`migrate generate`, `migrate check`, `ci`, `check` and [`clickbox dev`](dev.md) replay these tables with the plain engine, because their engine has no Keeper. This tests the SQL, not the replication.

### Before the first apply

- The database has the `Replicated` engine and one shard. With several replicas, every table that a migration creates needs a replicated engine, because the others would hold different rows on each server.
- All replicas share the migration history. Clickbox creates the journal table, but not its database. Create that on every server, with the shard and replica names that your database uses, for example `CREATE DATABASE clickbox ENGINE = Replicated('/clickhouse/databases/clickbox', '{shard}', '{replica}')`.
- A server that joined just now can lack part of the history. Commands that read the history, such as `migrate status` and `migrate apply`, then wait up to five seconds and stop with an error, until that server has all of it.
- Clickbox never converts a journal. If `clickbox` already is another kind of database, create one with another name and set [`journal`](configuration.md#project-configuration) to a table in it. The error of `migrate apply` prints the statement.
- The account needs `SELECT` on `system.clusters`, `system.database_replicas` and `system.replicas`.
- To change an existing replicated table with `ALTER`, for `INSERT`, for a migration that waits for a backfill, and for `migrate resolve`, the account also needs `SELECT` on `system.zookeeper`. `migrate adopt --apply`, and `schema accept`, `restore` and `push` with `--confirm`, need it too, if the project manages a replicated table. `migrate plan` warns if a pending change needs it, and `migrate apply` stops before the first statement. We recommend it even if you do not use `ALTER`, because fewer attempts then stay blocked after an error or a lost answer.

**Why Clickbox reads Keeper.** ClickHouse can report an `ALTER` as done on every replica while one of them still has the old columns. Only Keeper shows when each one has the change. An application that you deploy right after `migrate apply` could otherwise fail on that server.

**What the grant allows.** ClickHouse cannot limit it to one table. The account can read everything that ClickHouse keeps in Keeper, including the definitions in other `Replicated` databases with any passwords in them, and users and named collections if your servers store them there. Give it only to the account that applies migrations.

### What apply does

Any replica can run a command. Before each statement, Clickbox checks that all replicas of the database and of the journal are online and up to date. If one is not, or if a replica was added or removed during the run, it stops and names it. To remove a replica that no longer exists, use `SYSTEM DROP DATABASE REPLICA`.

After an `ALTER`, Clickbox waits up to five minutes until every replica has the new definition and has changed its stored parts. If one does not get there, `apply` stops and says which one and what it still lacks. ClickHouse has accepted the statement, so nothing needs to be sent again. Repair the replica, then run `migrate resolve <attempt-id>`, which sends no statement, or `migrate apply`, which then also runs the migrations that are left. A wider column type or `MATERIALIZE PROJECTION` can take longer than that for a large table. Then run one of them once the work is done. See [recovery](recovery.md#replicated-tables).

After an `INSERT`, Clickbox waits in the same way until every replica has fetched the rows, also those that views of your migrations wrote to other replicated tables. Rows that others insert later do not prolong this. Rows that a replica was already fetching when it reached those of the migration can. By default, ClickHouse leaves out rows if a replicated table recently got exactly the same ones. Clickbox turns that off with `deduplicate_insert = 'disable'`, so a second seed with the same rows writes them again, as on a table without replicas. It also sets `materialized_views_ignore_errors = 0`, so that a failing view is an error, and `insert_quorum = 0`. The account must be allowed to change these three settings. An `INSERT` also needs `SELECT` on `system.zookeeper`, and `migrate resolve` of one can need it on `system.query_log` too.

**Before an `INSERT` into a table whose views read other tables,** for example in a join, Clickbox waits until every replica has all rows of those tables. The view runs on one server only, and would leave out what that server lacks. It also waits right before a migration that [waits for a backfill](backfills.md#replicated-tables), until every replica has the rows of that backfill. If a wait ends after five minutes, `apply` names the replica and has not sent the statement. Repair the replica, then run `migrate apply` again.

Each replica loads a dictionary by itself, so its rows can differ between them until the next reload.

### Tables that views read

A materialized view runs only on the server that gets an insert, never for rows that arrive from another replica. Without an error, it would miss the rows that somebody inserts through a server that does not have the view. A view with `REFRESH` and a joined table read the rows of one server only. So before `migrate apply` creates a view or changes its query, it checks every table that the view reads:

- **A replicated table** must have exactly the replicas of the database. Clickbox compares `total_replicas` in `system.replicas` with the number of replicas of the database. A replica that is detached still counts.
- **A table without a replicated engine** can only be the first table of a view without `REFRESH`, if the database has several replicas. Each server then runs the view for its own rows, and a replicated `TO` table collects them. In a join, in a subquery or with `REFRESH`, Clickbox refuses it. It also does if the query uses the name of the table a second time, even for something else, so choose other names in `WITH` and for aliases.

If a view does not pass, `apply` sends nothing. It checks again right before the view, because another replica can join during the run. `migrate plan` warns about both new and existing views, also about one that a pending migration drops or changes, because its table can already lack rows. `migrate adopt --apply` and `schema accept` give the same warning and continue, because the view already exists.

**Clickbox does not watch your tables.** If somebody adds a replica outside the database after the view was created, the view misses the rows that arrive there, until you run `migrate plan` and see its warning.

A table in [`external/`](existing-database.md#tables-you-do-not-manage) can be replicated too. The project then needs everything under [Before the first apply](#before-the-first-apply), even if none of its own tables is replicated. `schema pull --external` refuses a table with its own Keeper path or replica name.

### What does not work yet

In a project with replicated tables, `migrate apply` does not send `EXCHANGE TABLES`, `MATERIALIZE PROJECTION` and `CLEAR PROJECTION` for other tables, because it could not find out what became of them after an error.

These commands refuse a project or database with replicated tables, also if the only one is in `external/`, and change nothing. They still do after the last one is dropped, because the migration history stays shared:

- all `rebuild` commands that create or copy a table

`schema accept`, `schema restore` and `schema push` work. `restore` and `push` refuse a column with a new type, as they do without replicated tables. See [drift with replicated tables](drift.md#replicated-tables).

Replicated tables in an `Atomic` database, `ON CLUSTER` and `Distributed` tables are not supported.

Some definitions and changes are refused earlier, by `migrate generate`:

- **A Keeper path or replica name of your own.** `migrate generate`, `migrate plan` and `migrate adopt` refuse them, but `check`, `ci`, `dev`, and `migrate check` without a `schema/` directory accept them, for projects that another tool deploys.
- **`EXCHANGE TABLES`.** Stop reads and writes and rename both tables instead.
- **A view that [replaces its table](#views-that-replace-their-table).** Use `REFRESH` with `APPEND`.
- **A [materialized view without a `TO` table](existing-database.md#materialized-views-without-a-to-table) that has a replicated engine.** `migrate adopt` names it. Create a replicated table and a view with `TO` that writes to it.
- **Another sorting key or partition key, and a column type other than a wider integer in a `ReplicatedMergeTree` table.** Create a second table, or add a column, and copy the rows into it.

## What the journal records

Each event stores the project, database, migration path, checksum, attempt ID and phase. Journals created by current versions also record server timestamps, a checksum version, the attempt ID as the statement's query ID and the elapsed milliseconds for completed attempts. Journals created by earlier versions keep their original columns and continue to work.

New project journals record nonzero table UUIDs at creation or adoption. Renames carry the identity forward, `EXCHANGE TABLES` swaps two of them and drops retire them. Legacy projects, tables without UUIDs and historical events without recorded identities use definition comparisons only. To enable tracking for future creates and adoptions on an older project journal, run `ALTER TABLE clickbox.migrations ADD COLUMN IF NOT EXISTS table_ids String` with your journal's name. Clickbox cannot infer a past UUID from today's table. Upgrade all runners before accepting a replacement because earlier clients cannot read identity acknowledgements.

Clickbox supports the journal layouts created by published releases. It never alters an existing journal. To record durations in a journal without the `duration_ms` column, run `ALTER TABLE clickbox.migrations ADD COLUMN IF NOT EXISTS duration_ms Nullable(UInt64)` with your journal's name. For a legacy project, run it on `_clickbox_migrations` in each target database. Durations start with the next event. Earlier rows keep working without one.

Clickbox compares the visible row count across all projects with `system.tables.total_rows` before reading migration or backfill history. A mismatch after a second check or missing totals stops the command. Check for row policies and concurrent writes. This check cannot detect a policy that currently hides no rows.

Some settings of a ClickHouse user, such as `limit`, `read_overflow_mode = 'break'` or `additional_table_filters`, leave out rows without an error. With a part of the history, an applied statement would look pending. With a part of the live schema, Clickbox could miss a view that a change breaks. See [settings of the account](configuration.md#settings-of-the-account).

To store the journal somewhere other than `clickbox.migrations`, see [configuration](configuration.md#project-configuration).
