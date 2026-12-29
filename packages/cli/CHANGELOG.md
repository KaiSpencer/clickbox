# clickbox-cli

## 0.14.1

### Patch Changes

- 43bbbe1: Name the unknown column when `clickbox check`, TypeScript or the editor reports `UNKNOWN_IDENTIFIER`, as in `UNKNOWN_IDENTIFIER nmae`. Pull request reports from `clickbox ci` still leave the name out.
- 64082e5: Fix five problems in migrations and schema commands:

  - An `INSERT` in a migration no longer leaves rows out of a view's table without an error if the account has `materialized_views_ignore_errors = 1`. A view that fails is now an error, and `migrate apply` stops before it sends anything if the account may not change that setting.
  - `SummingMergeTree((n))` and `SummingMergeTree(n)` no longer count as different.
  - `schema accept` no longer leaves a migration file behind if it cannot prepare the migration history. If something fails after it wrote the file, the message says what to do with it.
  - With replicated tables, the approval of the first `migrate apply` now works on every server, not only on the one that made the plan.
  - With replicated tables, the previews of `schema push` and `schema restore` no longer show an approval, or "No changes", if Clickbox could not check that every replica has the current definitions and that the new tables fit. `--json` then has `blocked: true`.

## 0.14.0

### Minor Changes

- 5b4d6ff: `backfill reverify` and migrations that wait for a backfill now work in projects with replicated tables. Right before such a migration runs, Clickbox waits until every replica has all rows of the backfill, also those that views wrote. A seed now waits for the tables that views on its target join, because a server that lags would leave out rows of the view without an error.

### Patch Changes

- 6fb47b4: Fix wrong numbers from `clickbox insights --cluster` on ClickHouse 26.4, 26.5, 26.6 and 26.7. The numbers of one server were shown for every server of the cluster, without a warning, so totals, p95 and comparisons were wrong. Run the command again if you used it on one of these versions. Clickbox now also stops with an error if ClickHouse returns the numbers of one server for another one.

## 0.13.0

### Minor Changes

- c3bc4f3: `migrate plan`, `ci` and the approval message of `apply` now say who runs a materialized view with `DEFINER` or `SQL SECURITY`, which rights that user needs, and what it means for your inserts if a view is created again without its clause. `migrate generate` and `schema push` stop if the view in `schema/` has lost its clause. `apply` stops before the first statement if your account lacks the grant for the clause, or if the server would add a clause to a view that has none. If your account cannot read `system.users`, `apply` now says so and continues, where it used to stop.

  This also fixes a view without `REFRESH` that has `DEFINER = CURRENT_USER`, or `SQL SECURITY DEFINER` without a user. If an account other than `default` deployed it, `apply` failed with "Target verification failed", and `schema diff` reported the view as changed. Databases in that state are clean after the upgrade, without any other step.

- ece7c19: Run backfills in projects with replicated tables. `backfill create`, `run`, `resume`, `pause` and `resolve` now work there. Any server can run them, but only the server that got a batch can `resolve` it. Before every batch and every check, Clickbox waits until all replicas have all rows and no unfinished mutation, because a server that lags would copy fewer rows without an error. `reverify` and migrations that wait for a backfill do not work with replicated tables yet.
- 6ca55ee: Change stored rows of replicated tables. `migrate apply` now widens integer columns and runs `MATERIALIZE PROJECTION` and `CLEAR PROJECTION` on replicated tables, and waits until every replica has finished. `migrate resolve` finds out from Keeper what happened after a lost answer. If somebody stopped a projection statement with `KILL MUTATION`, run it by hand and then resolve the attempt. `schema accept --allow-rewrite` records a wider integer type once every replica has changed its stored values.

  `schema push` and `schema restore` now also say how many statements ran if the check after creating an ordinary view fails.

- 78af206: Insert seed rows in projects with replicated tables. `migrate apply` now sends `INSERT … VALUES` there and waits until every replica has the rows, also those that managed views write to other tables. A second seed with the same rows writes them again, although ClickHouse leaves out repeated inserts into replicated tables by default. After a lost answer, `migrate resolve` on the server that ran the statement can prove it. Once a migration has such a statement, every person and CI job that runs `migrate` on the project needs this version. Clickbox 0.12 stops with an error and sends nothing.

### Patch Changes

- 0cc4723: On ClickHouse 26.3, a materialized view with column names but no types, such as `CREATE MATERIALIZED VIEW v TO t (id) AS …`, no longer makes `migrate apply` fail with "Target verification failed". `schema diff` reported the view as changed, although only its stored text differs. Databases in that state are clean after the upgrade, without any other step.

## 0.12.0

### Minor Changes

- 578c26f: `migrate generate --drop-view` can drop a materialized view without a `TO` table. This deletes its rows, so `migrate plan` says how many rows and bytes each view has, and the approval covers exactly that view and its internal table. It refuses this in a self-hosted `Replicated` database, where other replicas can hold other rows. If someone dropped the view already, `migrate apply` and `schema accept --drop-view` can record that, but only if its internal table is gone too.
- bcb9879: Record existing replicated tables and changes made to them by hand. `migrate adopt --apply` and `schema accept` now work in projects with replicated tables, from any server, because all replicas share one history. Both need `SELECT` on `system.zookeeper` and stop, before they write anything, if a replica does not have the current definition of a table. `schema accept` still refuses a column of a replicated table with a new type. Backfills and rebuilds do not work with these tables yet.

  `migrate plan` now also warns about a view that may have missed rows if a pending migration drops or changes that view.

- 64d5787: Apply migrations with replicated tables, in a `Replicated` database on servers that you run yourself. `migrate apply` creates, changes, renames and drops them, together with views and dictionaries, and all replicas share one migration history. It reports an `ALTER` as done only when every replica has the change, which needs `SELECT` on `system.zookeeper`. After a lost answer, `migrate resolve` finds out from Keeper what happened. Seeds, changes that rewrite rows, backfills and rebuilds do not work with these tables yet.
- 5a4f64e: Use replicated tables in `external/`. `schema pull --external` accepts them, and views can read them. Before `migrate apply` creates a materialized view in a project with replicated tables, or changes its query, it checks that every replicated table the view reads has exactly the replicas of the database. A replica outside the database would get rows that the view never sees. It also refuses a view that joins or refreshes from an external table with different rows on each server. `migrate plan` warns about new and existing views.
- 452ba37: Notice a stopped change of a replicated table. If somebody runs `KILL MUTATION` while `DROP COLUMN`, `RENAME COLUMN`, `DROP INDEX`, `DROP PROJECTION` or a new `TTL` still changes stored parts, `migrate apply` and `migrate resolve` no longer report the statement as done, because a replica can still have the old parts. The attempt stays open, and the recovery guide says how to check and repair each replica. After that, `migrate resolve <attempt-id> --repaired` records the statement without sending it again. `migrate status` shows that a person confirmed it.
- 93aade7: Correct replicated tables with `schema restore` and `schema push`, from any server. After each statement, they wait until every replica has the change, and stop before the next one if a replica does not. The approval also covers the set of replicas, so preview again after adding or removing a server. With `--confirm`, both need `SELECT` on `system.zookeeper`. If one of them stops halfway, the message says how many statements ran on every server and how to check each server.
- 7269293: Manage ordinary views with `DEFINER = user SQL SECURITY DEFINER`, `SQL SECURITY INVOKER` or `SQL SECURITY NONE`, also when you adopt a database. The clause decides who can read the rows behind a view, so it never changes silently. `migrate plan`, `ci` and `schema diff` name the old and the new clause. A statement that creates a view again without its clause is refused, because ClickHouse would remove the clause without an error. To remove it, write `SQL SECURITY INVOKER` once. Before the first statement, `apply` checks that the user exists and that your account has the grant for the clause.

### Patch Changes

- d8c99a1: `migrate apply` works again for a table or view that uses `sipHash64Keyed`, `sipHash128Keyed` or `sipHash128ReferenceKeyed`. On ClickHouse 26.3, 26.8 and 26.12, `apply` failed after it had created such an object and then refused every later migration, because the server shows `[HIDDEN]` instead of the key and Clickbox took that for a change. ClickHouse 26.4 and 26.7 show the key and were not affected.

  If you are stuck there, upgrade and run `migrate apply` again. The object was created correctly, so you do not need to change your migrations or the database. If anything else in the definition differs, `schema diff` still shows it.

  If you followed the earlier advice and keep such a view outside your migrations, you can manage it again: drop the view by hand, then create it with a new migration. New rows that arrive while a materialized view is missing do not reach its table, so stop the inserts first.

- c05f167: `migrate apply` no longer deletes the rows of a materialized view that took the name of one from your migrations. If a run created a view and then dropped it, someone could replace the view in between with one that has no `TO` table, and `DROP VIEW` deleted its rows without an approval. Clickbox now checks right before every `DROP VIEW` that the view still writes to a `TO` table.

  It also compares the UUID of a table or view right before every statement that changes, renames or drops it. If someone replaced it, `apply` stops and that statement is not sent. Before, `DROP TABLE` or `DROP COLUMN` could reach the new table, and other changes could end with an unknown outcome. Databases with the `Ordinary` engine have no UUIDs, so Clickbox cannot detect a replacement of the same kind there.

## 0.11.0

### Minor Changes

- 804e347: `migrate adopt` supports materialized views without a `TO` table. Clickbox checks them for drift, including their internal table, and lets queries and ordinary views read them. It stops if another table took the place of the internal one, because ClickHouse can then no longer use the view. It never changes or drops them, because that would delete their rows, and it cannot create them in another database yet. New views still need a `TO` table.
- 7d22769: Read, check and generate definitions of replicated tables. `schema/`, `migrate generate`, `migrate check`, `ci`, `dev` and `migrate adopt` now accept `ReplicatedMergeTree` and its five variants without Keeper arguments. Clickbox still cannot apply migrations with these tables: `migrate plan` and `migrate apply` refuse them, and say so.

### Patch Changes

- 97faa2d: `clickbox check --compare live` now reports a dictionary that `schema/` no longer has, and a table that a migration renamed before `schema/` dropped it. It also works in projects with several thousand tables, where it stopped with `Cannot inspect live metadata`.
- 7c47950: Stop writing and sending `[HIDDEN]` in place of a key. ClickHouse shows that text instead of the keys and passwords in a definition, and Clickbox copied it. For a default, a TTL or a view with `HMAC`, the result was valid SQL that **computed with the text `[HIDDEN]` as the key**, without an error.

  In 0.9.0 this happened with `migrate adopt`, `migrate generate`, `migrate revert`, `schema accept`, `schema push`, `schema restore`, `schema pull --external`, and changes to an existing database in `clickbox dev`. `migrate adopt` in 0.8.0 did it too. These commands, and `rebuild create`, now stop before they write or send anything, and name the object. `migrate check` and `migrate plan` warn about existing migrations with that text.

  **Check your project:** search `migrations/`, `schema/` and `external/` for `[HIDDEN]`. If you used `schema push` or `schema restore`, also look at the values in the database. If a migration with the text was not applied yet, write the right key into it. If it was, the objects use the wrong key and rows written since then have wrong values. Correcting the definition does not correct those rows. [Recover from failures](https://clickbox.dev/docs/recovery#a-key-that-became-hidden) has the steps.

  `clickbox dev` also no longer keeps the old key when you change only the key in `schema/`. It asks for a reset. When it prints a statement, it shows `…` instead of each value, because the value can be a key.

- 4db400f: Every error now calls the ID in `migrations/.clickbox.json` the project ID. Some said "project UUID".
- e1ef46e: Refresh verified ClickHouse builds through 26.12.
- 8a06010: Say what to do in two errors. In a project with a `tsconfig.json` that `clickbox init` has not changed yet, `migrate`, `check` and other commands now name that command. For another config file, such as `tsconfig.app.json`, they show the entry to add. With `enable_analyzer = 0` on ClickHouse 26.9 or later, which no longer accepts it, they say to remove the setting and no longer to allow it for the account. Errors of `clickbox` in your application no longer blame the account for it either.

## 0.10.0

### Minor Changes

- 9662cc0: `migrate adopt` supports dictionaries. It orders them with the tables and views that use them, and names what else to select with `--table`. It refuses a dictionary with inline credentials, or with something else that Clickbox does not support, and never shows its definition.
- ecf62d3: `backfill create` now supports views that group by `toDate(ts)` or `toDate(ts, 'Asia/Tokyo')` of a `DateTime`. `--from` and `--to` are days in the time zone that the view uses, and days with 23 or 25 hours are copied as a whole.

  If neither the column nor the key names a time zone, such a job also records the one in use, and stops if it changes before the job is verified.

  Upgrade the CLI everywhere before you commit such a job. Earlier versions refuse it with `Invalid version 2 backfill.json`.

- 9c7f2bd: A backfill can now be verified if its schema changed after every batch was checked but before the job was verified, for example because a migration added a column that the job doesn't use. `status` then says `needs verification` instead of `blocked`, and `backfill reverify` finishes the job without inserting anything. It names the change and stops if the job uses a changed column, or if the view, the destination or anything else in the source changed.

  Upgrade the CLI everywhere, including CI, before you use `reverify` on such a job. Earlier versions then report `Inconsistent journal` for this job, and migrations that wait for it stay blocked there.

- 9e795e8: `backfill create` now supports views with a `WHERE` that compares columns with fixed values, such as `status IN ('paid', 'sent') AND amount > 0`. It refuses filters that could find other rows later or with other settings, such as `ts > now()`, and says why.

  Such a job stops if its files and the definition of the view no longer have the same filter.

  Upgrade the CLI everywhere before you commit such a job. Earlier versions refuse it with `Invalid version 2 backfill.json`.

- f7d4a59: `clickbox dev` now also works in projects without a `schema/` directory. It creates the local database from `external/` and all your migrations, then loads `seed/`. New statements at the end of your migrations run in place if they keep every row. If you edit or remove a statement that already ran, or a new one could lose, rewrite or change rows, Clickbox explains why and offers a reset. Every new `MODIFY COLUMN` with a type or default also needs a reset. So does a new column, unless the table uses `MergeTree` or `ReplacingMergeTree`, and a new projection, unless it uses `MergeTree`, because merges of other engines could change your rows.

  In projects with `schema/`, a change no longer runs if you made a table, column, index or projection of the same name in the local database yourself, or changed the type of a column that it modifies. Clickbox names it instead.

  An ordinary view with the name of one in your definitions belongs to the definitions. If you replaced it by hand in the local database, the next change to it replaces or drops yours. New tables and views are created without `IF NOT EXISTS` there, so ClickHouse refuses a name that you took while a change was running.

- eb526c6: Support `CREATE DICTIONARY` in `schema/`, and column defaults and views there that use a dictionary. `migrate generate` creates new dictionaries, and orders tables, dictionaries and views by what they use. `migrate check` compares dictionaries too, and `clickbox dev` creates them empty.

  A missing file never drops a dictionary. `migrate generate`, `migrate check` and `schema push` stop and say what to add to `schema/`. To drop the dictionary instead, run `migrate generate` with `--drop-dictionary <name>`.

- e5153c5: Support `CREATE DICTIONARY` and `DROP DICTIONARY` in migrations, for tables that Clickbox manages and for PostgreSQL, MySQL and HTTP sources with a named collection. Clickbox refuses a definition with a password, an address or an option that it does not know, and keeps the statement out of errors, `--json` and the migration history. It also hides the definition of a live dictionary that it would refuse.

  Clickbox refuses changes to a table that would break a dictionary that reads it, and stops before a dictionary is dropped while a default or a view still uses it. It does not check dictionaries that no migration created. `migrate plan` lists them, and `--confirm` approves that list.

- 27c179b: Support `dictGet`, `dictGetOrDefault`, `dictGetOrNull` and `dictHas` in column defaults, views, materialized views and typed queries, for dictionaries that a migration creates. Offline checks know their types without loading the dictionary. Clickbox refuses an unknown dictionary or attribute, a name that is not in quotes, a key that is the same for every row in a statement that is not applied yet, and `DROP DICTIONARY` while a default or a view in your migrations uses it. `migrate check` and `clickbox ci` only warn about such a key. `migrate plan` warns that inserts and queries fail while the dictionary cannot load.

  `schema push` can change a table that a dictionary reads, unless the change would break the dictionary.

- 1c7c5be: Change the sorting key, primary key or partition key of a `MergeTree` table that holds rows. `clickbox rebuild create <table>` writes the migration from `schema/`, `clickbox rebuild run <table> --ingestion-paused` copies and compares the rows, and `clickbox migrate apply` swaps the tables. Writes must stay paused from the start of the copy until the swap. It works for plain `MergeTree` tables on one server, not on ClickHouse Cloud. Before you pause writes, `rebuild create` and `migrate apply` look for rows that do not fit the new table. This finds most problems, not all of them. If a copy stops later, the old table keeps its rows and stays in use. See the new guide "Rebuild a table".

  `migrate generate`, `migrate check`, `migrate rebase` and `schema push` leave out the old table that a rebuild keeps, until you drop it with `--drop-table`.

- e4b4fe8: `schema accept`, `schema restore` and `schema push` support dictionaries. `accept` records a changed dictionary in a new migration. `restore` and `push` use `CREATE OR REPLACE DICTIONARY`, so the name always exists, and never send it again after a lost answer. To drop a dictionary, pass `--drop-dictionary <name>`.

  They refuse to record or replace a dictionary with inline credentials, or with something else that Clickbox does not support, and never show its definition.

- 3fe75b5: Support `CREATE OR REPLACE DICTIONARY` in migrations. `migrate generate` writes it when a dictionary in `schema/` changes, in an order that works for the tables and views that use the dictionary.

  Clickbox compares both definitions. It refuses a new one without an attribute that a default or a view uses, or with another type for it, another key or another kind of layout. `migrate plan` warns that the dictionary has to load again, and that stored rows keep the values that were looked up when they were inserted. After a lost answer, Clickbox never sends the statement again, and `migrate resolve` records it only if the target has a new dictionary with the intended definition.

- fa55363: `rebuild restart` now also works after an insert whose outcome is unknown, for example because the connection was lost and the query log has no record of it. Before, such a rebuild could not go on, and later migrations waited for it.

  Each insert of a copy now carries a condition that lets it write only to the table that the copy began with. If it still arrives after the restart, it fails and writes nothing to the new copy. `restart` says that the outcome is unknown before it asks for approval, and never sends the insert again.

  Inserts that an earlier version of Clickbox sent do not have this condition. If the outcome of one is unknown, `restart` still refuses until `rebuild resolve` has found it in the query log. A copy that an earlier version has started can continue.

  After a restart with an unknown insert, use this version or a later one for the rest of the rebuild. Earlier versions see the open insert and refuse to copy or swap the tables.

- 3cdf71e: `migrate revert` supports migrations that create, replace or drop a dictionary. The earlier definition comes from your migrations. To undo a migration that creates a dictionary, pass `--drop-dictionary <name>`. If a later migration needs what the revert would remove, the error now names what needs it, for tables and views too.

  `migrate apply` now looks for objects that started to use a dictionary right before it sends `DROP DICTIONARY`, after it recorded the attempt. If it finds one, it sends nothing and records the attempt as failed.

### Patch Changes

- f7d526e: A backfill is no longer recorded as verified if a migration ran in the meantime. For example, a column that was dropped and added again looks the same, but the copied rows can have other values. The error names the migration. If it has nothing to do with the job, check `backfill status`. Then run `reverify` if it says "needs verification", and `resume` if not. Both repeat only the checks and insert nothing again.
- 5c4d097: You can upgrade in the middle of a rebuild. A copy that Clickbox 0.9.0 has started, paused or verified continues where it was.

  In rare cases `rebuild status` asks you to run `rebuild restart` instead. The table keeps all its rows. This can happen if:

  - the table has more than 10 million rows and no partitions, and ClickHouse has not merged away rows that you deleted with `DELETE FROM`,
  - the partition key depends on the time zone of the server, for example `toYYYYMM(ts)` with a `DateTime` that has no time zone of its own, and that time zone has changed since the rows were written, or
  - the table has partitions and a column of its own named `_partition_value`.

- 654f320: `clickbox dev` no longer runs a change from `schema/` in place if merges could then change or delete your local rows. Before, a new number column in a `SummingMergeTree` table deleted older rows whose numbers were all 0. A new column now needs a reset, unless the table uses `MergeTree` or `ReplacingMergeTree`. A new or dropped projection needs one, unless the table uses `MergeTree`. A table whose `TTL` has a `GROUP BY` always needs one for these changes. The same goes for a table that you replaced by hand with one of another engine.

  The note about a removed `TTL` in `clickbox dev`, `migrate generate` and `migrate plan` now names the rule that is gone. It said that nothing expires any more, even if the table or a column had another `TTL`.

- cad0265: Clickbox now gets complete answers from the server, or stops, if the settings of the ClickHouse user cut results short without an error. This concerns `limit`, `offset`, `page`, overflow modes such as `read_overflow_mode = 'break'`, `additional_table_filters`, `additional_result_filter`, `filter`, the query cache and a few others.

  Before, with `limit` set for the user or its settings profile and a history with more rows than that, `migrate apply` could send a statement again that was already applied. An `INSERT` then stored its rows twice. `migrate resolve` could record an attempt as verified that the server had refused. `migrate plan` could also miss a view that a change breaks. The default settings of ClickHouse are not affected.

  Clickbox now sends the default of these settings with everything it reads, except in `clickbox insights`. Your migration statements keep the settings of your user.

  **Accounts with a locked setting:** if the server does not let the account change one of these settings and it has another value than the default, such as `limit = 1000`, commands that read from the server now stop. The error names the setting and the value to set for the account or in its settings profile. A setting that is locked at its default is fine.

  If the user has a `filter`, which cannot be turned off, commands that read the migration history stop. Rebuilds and backfills now also handle `page`.

- 82afbb3: `migrate plan` warns if an ordinary view sets `compatibility` to a version before 21.2 in its own `SETTINGS` and reads something that the migration changes. On ClickHouse 26.6 and 26.7, the target gives a wrong answer about the types of such a view before the migration has run. So `plan` said nothing, and only `apply` reported a view with outdated types, after the last statement.
- 8042526: A typed query no longer promises a row type that a parameter can change through a name from `ARRAY JOIN`, `WHERE`, the select list or a subquery. Before, only names from `WITH` counted. Such a query now has `Record<string, unknown>` rows, also if the name stands for only the parameter, as in `SELECT id FROM (SELECT {id:UInt64} AS id)` or `SELECT id FROM t ARRAY JOIN {ids:Array(UInt64)} AS id`. An alias in the outer select list, as in `SELECT {id:UInt64} AS id`, keeps its exact type. A parameter behind a scalar subquery is still not noticed.
- 5dbce5a: Success now means that the rows were written, also for a table with the setting `async_insert = 1`.

  ClickHouse can queue inserts into such a table although Clickbox sends `async_insert = 0`. If your account or client also had `wait_for_async_insert = 0` (the default is 1), an insert was reported as done before ClickHouse had checked its rows. Rows that it refused later were lost without an error. This affected `insert()`, writers and `INSERT` statements in migrations on every supported ClickHouse version, and `INSERT … SELECT` in commands, backfills and rebuilds since ClickHouse 26.10.

  - `clickbox` now waits until such rows are written. If the account may not change this setting, the error names it.
  - `clickbox-cli` now sends its writes with settings that stop ClickHouse from queueing them, and benchmarks wait for their rows. A `SETTINGS` clause in the SQL of a dev fixture still wins. Migrations do not accept one on an `INSERT` of rows. Before, a server that turned the setting on for all tables could also store the migration history under the wrong database, whatever `wait_for_async_insert` was. Later commands then did not find it, and `migrate status` showed applied migrations as pending.
  - `migrate resolve`, `backfill resolve` and `rebuild resolve` no longer take the query log as proof for an insert that was queued without waiting, or if the log does not show whether it was.

## 0.9.0

### Minor Changes

- 46c7370: `backfill create` now stores the definitions of the view and its tables in `backfill.json`, as `checked`. `backfill run` and `backfill resume` stop if one of them has changed since, because the job could then copy wrong rows. They also check the view again before they record the job as verified.

  Existing jobs have no `checked` and run as before. `backfill plan` says when a job has none.

  Upgrade the CLI everywhere before you commit a new job. Version 0.8.0 and earlier refuse such a job with `Invalid version 2 backfill.json`, or run it without the comparison if it has no `version`.

- 5e03354: `backfill create` now supports `AggregatingMergeTree` destinations. Views can write `SimpleAggregateFunction` columns, and the states of `count`, `sum`, `min`, `max`, `avg` and `uniqExact`. The generated check compares the stored states, so it finds rows that were added twice even when an average does not change.
- fbf1535: `backfill create` now writes jobs for views with several keys, and for `sum`, `min` and `max` as well as `count()`. The destination can be a `MergeTree`, `SummingMergeTree` or `Memory` table. Choose the column to split into batches with `--range-column` when several keys qualify. Views whose result could not be checked exactly, such as sums of floats, are refused with the reason. This also applies to views with one key and `count()` whose destination could lose rows, such as a `ReplacingMergeTree` or a count stored as `UInt8`.

  `backfill run`, `resume` and `reverify` now send safe values for settings that can make a copy or its check wrong without an error, such as `group_by_overflow_mode`. If the server doesn't allow that and your user has an unsafe value, they stop and name the setting and its safe value.

  `requires` in `backfill.json` now names the latest migration that changes the view or one of its two tables, not always the one that creates the view. A job can't run before that migration is applied.

- 39ce210: Check every branch that an `Enum` or `Bool` parameter chooses. ClickHouse ignores the branch of an `if`, `multiIf` or `CASE WHEN` that a parameter rules out, so a misspelled column there used to pass and fail in production. `clickbox check`, the type mapper and the editor now try each value, and name the ones that fail, as in `UNKNOWN_IDENTIFIER when sort is "oldest"`. Comparing an `Enum` parameter with a name it doesn't list is an error too.

  Existing queries with `Bool` parameters can show new errors. Fix the branch that the error names, because the query fails at runtime with those values. If a query has more than 64 combinations of these values, use fewer such parameters in it or split it.

  Rows also keep their exact type when `WITH` names a parameter that the selected columns don't use.

- e719bf5: Add `clickbox ci`, a report on what a branch does to your ClickHouse schema and queries. It lists broken queries, migrations that a deployed database would refuse, data loss, rewrites, missing backfills and changed types, compared with the commit where the branch started. It needs no database. `clickbox ci init` writes a GitHub workflow that keeps one comment on each pull request up to date, together with your benchmarks. It replaces the workflow of `clickbox bench init --github`.
- e046bb6: Add `clickbox dev`, a local ClickHouse for your project. It runs in Docker, creates the tables in `schema/`, loads sample rows from `seed/` and applies schema changes when you save them. A change that would lose or rewrite rows is explained and waits for a reset. `clickbox dev -- npm run dev` also starts your application with `CLICKBOX_URL` set to that database. Set `dev: { version }` in `clickbox.config.ts` to choose the ClickHouse release.
- f3399a2: Accept `EXCHANGE TABLES a AND b` in hand-written migrations, to put a rebuilt table in place of the original. The swap needs approval and an `Atomic` database, and Clickbox tracks the UUIDs of both tables. It is never sent twice: after a lost connection, `migrate resolve` checks which table has which name. `migrate revert` refuses a migration with a swap.

  No swap runs while a backfill of the project has started and is not verified. `backfill run` and `backfill resume` now look at the migration history again before their first insert, and stop without sending it if a migration has run or started since they began.

  Two overlapping runs of one backfill no longer write rows twice. Before every insert, a run checks that no other run has written that batch or finished the job, and stops if so.

- 5137c7a: `migrate generate`, `migrate revert`, `migrate adopt` and `clickbox dev` now handle ordinary views.

  `generate` replaces a view after the changes it depends on and before the views that read it. This includes views whose files you did not edit, such as one that returns a widened column. To remove a view, pass `--drop-view`.

  `adopt` takes over existing views. If a view still returns old types from before a change to its table, `adopt` stops and prints the statements that fix it.

- 99afac5: Add `clickbox insights`, which ranks your `.sql` files by what they cost in production. It reads the query log of the server in `CLICKBOX_URL` and shows runs, failures, time, rows and bytes read, and peak memory for each file. It changes nothing on the server and needs an account that can read ten columns of `system.query_log`, none of which hold SQL text or parameter values. It counts queries from SQL imports built with `clickbox` and `clickbox-cli` 0.8.0 or later.

  It adds up all versions of a file, also old ones that it finds in your local Git history, and compares the cost of one run with the period before. When a changed file first ran in production, it says so. Name a file, as in `clickbox insights queries/report.sql`, to see each version on its own.

  It reads the log of one server. `--cluster <name>` adds up the logs of every server of a cluster, and says so when one did not answer.

  `--untagged` lists the queries that belong to no file, with their kind, tables and cost, but without SQL text. It needs three more columns of `system.query_log`.

  `clickbox insights queries/user.sql --suggest` looks for a skip index that would let one file read less. It tries the index on the sample data of your benchmarks in a temporary ClickHouse server, and prints the line for your schema or the statement for a new migration. It changes nothing on the server, and needs Docker and the grant `SHOW COLUMNS`.

- 96cafc7: Support ordinary views in migrations: `CREATE VIEW`, `CREATE OR REPLACE VIEW` and `DROP VIEW`. Clickbox checks each view offline, orders `schema/` by what the views read, and gives typed queries the columns of the view.

  ClickHouse keeps the columns and types that a view had when it was created. Clickbox refuses a migration that would leave a view with outdated types, and `migrate plan` names the views that miss a new column.

  `CREATE OR REPLACE VIEW` would silently delete a table with the same name, so Clickbox checks the target again right before it sends the statement. After a lost connection it is never sent twice, and `migrate resolve` finds out whether it ran.

- 1eddd22: Migrations can now contain `ALTER TABLE … MATERIALIZE PROJECTION`, which builds a projection for the rows that are already stored. It needs approval, and `migrate plan` says that it can take hours and needs disk space. If nothing else in the run can change the size of the table, it also shows that size. If the connection drops, `migrate apply` watches the mutation until it is done and never sends the statement again. `migrate resolve` tells finished, running, failing and killed mutations apart. `CLEAR PROJECTION` deletes the stored data of a projection. On replicated tables, Clickbox waits for the replica that it is connected to.

  If a projection name was used before, clear the projection in the same migration, right after you add it. This deletes old files that the new projection could read. On tables that are not replicated, `migrate plan` then leaves out its note about them.

- db2b2ed: Migrations can now add and drop the projections of an existing table, with `ALTER TABLE … ADD PROJECTION` and `DROP PROJECTION`. `migrate generate` writes both, and replaces a projection whose definition changed. A new projection covers only rows that are inserted later, unless you build it for the others with `MATERIALIZE PROJECTION`.

  By default, `DELETE FROM` fails on a table with a projection, so adding the first one to an existing table needs approval, unless the table sets `lightweight_mutation_projection_mode`. On engines such as `ReplacingMergeTree`, Clickbox names the setting that ClickHouse needs. `migrate generate` now refuses a new or changed table that has a projection and `deduplicate_merge_projection_mode = 'ignore'`, because queries can then return wrong results. Existing migrations with that setting still work, with a warning.

- caa4ae1: `schema accept`, `schema restore` and `schema push` now handle ordinary views. `accept` records a changed view in a migration without touching it. `restore` and `push` drop the view and create it again, and never use `CREATE OR REPLACE VIEW`, which could delete a table with the same name.

  `restore` and `push` now check each object right before they change or drop it, and stop if it is not the one from the preview. If the response to a statement is lost, the message gives its query ID and says how to find out whether it ran.

- 48e8793: `migrate plan` and `migrate apply` now ask the target whether a view would keep outdated types after something that it reads changes. A server setting can change the types that a query returns, and the offline checks cannot see that. Both commands stop before the first statement and name the view to replace.

  A view that is older than a column of its table is no longer reported as drift if its types depend on a server setting.

### Patch Changes

- e6d497e: Report invalid parameters of an aggregate function, such as `quantile(2)(size)`, as an error in the query instead of an engine failure.
- 195cc6e: Functions that Clickbox refuses in a direct call, such as `sleep` and user-defined functions, are now also refused when they are called by name, as in `* APPLY(sleep)` or `arrayMap(sleep, xs)`. This applies to `clickbox check`, `clickbox explain`, the TypeScript mapper and the editor. `clickbox explain` already refused the `APPLY` form. An `Identifier` parameter can no longer supply the function, as in `arrayMap({f:Identifier}, xs)`. Columns that share a name with a refused function still work, except as the first of several arguments of these array and map functions.
- 4256f20: Jobs from `backfill create` for a view with one key and `count()` into a `SummingMergeTree` or `AggregatingMergeTree` now add up the rows of a group in `verify.sql`. A correct copy could fail this check until ClickHouse merged the rows. Existing jobs keep their files.

  `backfill create` refuses a `Memory` destination with `max_rows_to_keep` or `max_bytes_to_keep`, because the job could never pass its final check.

  When a limit such as `max_rows_to_group_by` stops a batch, the error now names it. A backfill can also use columns that are called `settings` or `outfile`.

- 4d40c65: Fix backfills that could end as `verified` although rows were missing from the destination. ClickHouse can skip rows without an error, and the copy and its check then missed the same ones.

  **Which versions and when:**

  - **The time zone changed after rows were written** (the server's, or that of the session that created the table), and the source has an expression such as `toYYYYMM(ts)` or `toDate(ts)` in its partition key, sorting key or a skip index. This affects jobs over a time range of a `DateTime` without a time zone in 0.6.0 to 0.8.0. It also affects jobs over a range of integers that the source turns into a time, as in `PARTITION BY toYYYYMM(toDateTime(id))`, in all versions up to 0.8.0.
  - **The default of the range column changed,** the column was added to a table that already had rows, and the filter of the job had been used before the change. This affects all versions up to 0.8.0 with ClickHouse 26.8 and later. We did not see it on 26.3.
  - **The cleanup of a dropped index or projection was stopped,** and a new one with the same name was added. This affects all versions up to 0.8.0.
  - **You wrote the job yourself, it groups by an expression such as `toDate(ts)`, and the time zone changed.** A projection or the sorting key could then put rows on an old day. This affects all versions up to 0.8.0.
  - **You wrote the job yourself, it uses `FINAL`, `DISTINCT` or a window function, and the time zone changed** while the source is partitioned by a time. ClickHouse can run these for each partition alone, so the destination can have rows twice or wrong values although the job is `verified`. `FINAL` can also do this without a new time zone, if a setting such as `do_not_merge_across_partitions_select_final` is on. We saw it for `FINAL` with the default settings, and for the other two on ClickHouse 26.8.

  If none of these applies to you, your jobs are not affected.

  **How to find out:** compare the destination with the source, as described in [Check a job from version 0.8.0 or earlier](https://clickbox.dev/docs/backfills#check-a-job-from-version-080-or-earlier). Row counts of the source are not enough. For a job with `FINAL`, `DISTINCT` or a window function, fill a new destination and compare the two tables.

  **How to repair:** [fill a new destination](https://clickbox.dev/docs/backfills#fill-a-new-destination). Don't empty the old destination, because it can have rows that the source no longer has.

  **What changes:** a job now counts its rows with and without its filter, and stops if ClickHouse skips some. Jobs that have started get this check when you resume them. Their files and history stay valid.

  **Some handwritten jobs now stop:** those whose `backfill.sql` gives the name of the range column to something else, as in `SELECT user_id AS id FROM events WHERE id >= …`, names a query with `WITH`, has a second filter such as `PREWHERE` or `HAVING`, or uses `DISTINCT`, `FINAL` or a window function. This includes jobs that have already started. Clickbox can't be sure then that the result is right. A job can't use `FINAL` at all, see [tables that need `FINAL`](https://clickbox.dev/docs/backfills#tables-that-need-final). For `DISTINCT`, use `GROUP BY`. The docs list [these queries and what to write instead](https://clickbox.dev/docs/backfills#queries-that-clickbox-cant-check). A range column with a name such as `null` or `true` now needs backticks in version 2 jobs, because SQL reads it as a value without them. Jobs from `backfill create` are not affected.

  **Every job stops if the setting `final` is on** for your ClickHouse user or in `CLICKBOX_URL`, also a job from `backfill create` and one that has started. It applies `FINAL` to every table, so a job could write several versions of a row after a time zone change. A backfill now always reads every stored row, as a live view does. If that is what you want, add `clickhouse_setting_final=0` to `CLICKBOX_URL`.

  **Every job now reads its range column in full twice,** before the first batch and before the final check. This includes a job that is already running when you upgrade the CLI, which gets at least the second read. A read limit such as `max_rows_to_read` or `max_execution_time` can stop it, and then the job stops too. The error names the limit and says that nothing wrong was found. Raise the limit and `resume`: finished batches are not copied twice.

  **Jobs can get slower.** They no longer use projections, the query condition cache or grouping in stored order. If a job relies on a projection, its batches read more rows.

- b7d646c: Accept a backfill that two runs checked at the same time. Before, two overlapping runs that only verified the same batches, finished the job together or ran `backfill reverify` together left a correct job `blocked`, and a migration that waited for it could not run. An insert that is open, repeated or conflicting still blocks the job.
- 3bd198d: `clickbox bench` reports how many fixture rows the tables hold after loading. Before, the number was too high when a sample query filtered its rows or when a materialized view wrote rows to another table.

  When ClickHouse refuses a statement, `clickbox bench` now prints the error once instead of twice.

- cad5674: `clickbox bench` no longer counts rows that a sample query filters out in its insert rates. Before, the rates were too high for such a query. They still can be if a materialized view reads from the table.
- e046bb6: `clickbox bench` can load `.jsonl` and `.ndjson` sample data. Before, these files failed with an error about object mode. An `INSERT` in a sample data file can now also start with a comment. The first row of a `.csv` file, or of CSV or TSV rows after an `INSERT`, is loaded as data, unless the `INSERT` itself turns header detection on. Before, ClickHouse could take a row of text for a header and leave it out.
- 65caefc: Keep brackets and other punctuation in the Markdown report of `clickbox bench`, for example in `Duration (ms)` and in the names of benchmarks.
- 1276827: Fix wrong migrations for definitions with bytes that are not UTF-8, such as `DEFAULT '\xFF'`. Versions 0.1.0 to 0.8.0 read such a byte as the character `�`. `migrate generate` then wrote `DEFAULT '�'`, and applying that stored other values than you asked for. It also reported no changes between `'\xFF'` and `'\xFE'`. In 0.1.0 and 0.2.0 this affected comments and the queries of views. Later versions also got defaults, `ENUM` names, TTLs, indexes, projections and table settings wrong.

  Every command that reads a definition now keeps these bytes and writes them as `\xFF`. Other definitions are read as before, including ones with a real `�`.

  If you use such bytes, finish running backfills on those tables before you upgrade, because the new version can refuse to resume them. After the upgrade, search `migrations/`, `schema/` and `external/` for `�`. If you find any that you did not write yourself, follow these steps in order:

  1. In `schema/`, write the right bytes, such as `'\xFF'`. `schema pull` and `migrate adopt` could write the wrong character there too.
  2. For a table in `external/`, run `clickbox schema pull --external --table <name>` again and confirm the change.
  3. Run `clickbox schema diff` before you generate anything. If the recorded definition has `�` where the server has a byte such as `\xFF`, the server is right and the record is wrong. This is the case after `migrate adopt`. Run `clickbox schema accept`, which corrects the record and leaves the table as it is. **Do not run `schema restore` here.** It would write the wrong character to the server.
  4. If `schema accept` refuses, because the difference is in a constraint, an `ENUM` name, a computed column or a key column, record a new starting point. Move `migrations/` and `schema/` to another place, set a new `journal` table in `clickbox.config.ts`, and run `clickbox migrate adopt`, then `clickbox migrate adopt --apply` on each database.
  5. A table that a migration created has the wrong character on the server too, so `schema diff` does not report it. Run `clickbox migrate generate fix_bytes`. It writes a migration that corrects the definition, which you review and apply like any other. It refuses what it cannot change in an existing table: `ENUM` names, constraints, `ALIAS` and other computed columns, defaults that are more than a plain string, and defaults of key columns. For those, write the `ALTER TABLE` yourself if ClickHouse accepts it, or create a replacement table and copy the rows with a backfill.

  None of these steps changes rows that already stored the wrong default. Find them with the bytes of `�`, for example `SELECT * FROM events WHERE position(name, '\xEF\xBF\xBD') > 0`, and correct them yourself. Rows in which someone stored a real `�` match as well.

- e9a0cb1: `migrate apply` checks a materialized view again right before it sends `DROP VIEW`. If someone has put another view under that name in the meantime, it stops and does not delete it.

  `migrate resolve` no longer records a dropped table or materialized view as gone when a row policy only hides it from the account.

- 1ed4307: `clickbox check --compare` and `clickbox ci` now compare the aggregate states that a view writes with the columns of its destination, instead of asking you to check such views by hand. They no longer report a view that writes a value of the right type to a `SimpleAggregateFunction` column, such as `count()` to `SimpleAggregateFunction(sum, UInt64)`.
- 93592ed: Find more objects that break when a migration renames or drops a table. Clickbox now also stops for unmanaged `Alias` tables, window views, tables made from a table function such as `remote()` or `merge()`, dictionaries that read the table through `merge()` or in their `WHERE`, and tables with a constraint, projection, TTL or default that reads it in a subquery or with `hasColumnInTable`. Before, `migrate plan` and `migrate apply` did not mention them, and they failed after the change. If Clickbox cannot tell whether one of them uses the table, the rename or drop still runs.
- fa95201: Ignore `log_level` in `CLICKBOX_URL`. Before, `?log_level=ERROR` or lower turned on the logs of the ClickHouse client in commands such as `check --live`, `explain` and `migrate`, in the TypeScript mapper and in the language server. A failed query then printed the server's full error, including SQL text and parameter values, to the terminal and to CI logs. `INFO`, `DEBUG` and `TRACE` also wrote log lines to stdout, which broke `--json` output, the mapper and the language server. Clients that your application creates are not affected, and other URL parameters still work.
- e046bb6: Commands that search a project for queries, such as `clickbox check`, now skip the `seed/` directory next to `migrations/`, because its files are sample data. If you keep application queries in a directory with that name, move them.
- f814a34: Fix a migration that stayed blocked after a lost connection. This happened with `ADD INDEX IF NOT EXISTS` for an index that exists, and `DROP INDEX IF EXISTS` for one that does not. Such a statement changes nothing, so `clickbox migrate resolve` could not prove that it ran. Clickbox now records it without sending it.
- 96d4636: Fix a migration history that stayed blocked after `clickbox migrate resolve`. This happened if the journal record of the original `migrate apply` arrived later than the one of `migrate resolve`, or if two people resolved the same attempt at the same time.

  If another command ends the attempt first, `clickbox migrate resolve` now stops and records nothing more.

- 5137c7a: `migrate rebase` now checks the moved migration in its new place for ordinary views that would return outdated types, and refuses the rebase if it finds one.
- 7ae5f01: `clickbox migrate plan` now warns if `EXCHANGE TABLES` gives a table its first projection, because `DELETE FROM` then fails on that table by default.
- 6b808d9: Fix an index or a column that is dropped and added again with the same name, which could give wrong query results. ClickHouse deletes the files of a dropped index or column in the background. Until that has finished, a new index with the same name could read the old files, and queries then missed rows without an error. If the deletion was stopped, for example with `KILL MUTATION`, a new column with the same name showed the old values.

  You can be affected in two cases:

  - The account that ran Clickbox has `alter_sync = 0`, which is not the default, and Clickbox dropped an index and added one with the same name. `migrate generate` does this for every changed index. Queries are right again once the deletion has finished. This concerns `clickbox-cli` 0.7.0 and 0.8.0.
  - Somebody stopped the deletion after a `DROP INDEX` or `DROP COLUMN`, and the name was added again later. The table stays wrong until you repair it. This concerns `DROP INDEX` since 0.7.0, and `DROP COLUMN` in every release.

  To repair an index, run `ALTER TABLE t CLEAR INDEX x`, wait until it has finished, and then run `ALTER TABLE t MATERIALIZE INDEX x`. Do this for every index that was added again after its deletion was stopped, or if you are not sure. To see whether queries missed rows, compare a `count()` with a filter with and without `SETTINGS use_skip_indexes = 0` while nothing writes to the table. Another result means that the index is wrong, but the same result does not prove that it is right. For a column, and for a rename that was stopped, see "A stopped cleanup" in the recovery guide.

  `migrate apply`, `schema push`, `schema restore` and `clickbox dev` now wait until the files are gone. They set `alter_sync = 1` for these statements if the account has 0, and stop before the statement if the account may not change it. Before they add a column or an index, they check the server for old files that it could read, and stop if there are any. After a server restart, ClickHouse no longer reports the files of an index whose deletion was stopped. If you stopped one, follow the recovery guide before you use the name again. `migrate resolve` does not record such a drop or rename until its files are gone. If the name was used before and the table has rows, this check needs `SELECT` on `system.mutations` and `system.parts_columns` for a column, and on `system.mutations`, `system.parts` and `system.data_skipping_indices` for an index.

- 25f4c17: Accept ordinary views that return a `Tuple` with named fields, such as `Tuple(id UInt64, name String)`. Clickbox refused such a view, because it read the type that its query returns as another type.

## 0.8.0

### Minor Changes

- 31fa450: `migrate adopt`, `schema accept`, `schema restore` and `schema push` support materialized views with `REFRESH` and without `APPEND`. Adopt such a view together with the table that it replaces. `restore` and `push` drop the view before they change its table, then create it again. When you accept a view that was dropped by hand, `accept` records the identity of its table, so later replacements are reported again.
- cc40567: Accept several changes in one `ALTER TABLE`, such as `ADD COLUMN a String, DROP COLUMN b`. Clickbox sends the statement as written, and approves and records it as a whole. `migrate plan` lists each change under `actions`. Changes that could delete rows depending on their order, or stop halfway, still need a statement of their own.
- 6e18f1f: Accept `IF EXISTS` on `DROP TABLE`, `DROP VIEW` and `DROP COLUMN`. If no earlier migration created the object, `migrate plan` says that there is nothing to drop, and Clickbox records the statement without running it. It refuses the statement if the server has an object of that name that no migration created.

  Accept `SETTINGS alter_sync` and `mutations_sync`, set to 1 or 2, at the end of an `ALTER TABLE`.

- 7be3e8d: Support materialized views with `REFRESH … APPEND TO`, which add rows to a table on a schedule. Migrations can create and drop them, and change their schedule or query in place with `MODIFY REFRESH` and `MODIFY QUERY`. `migrate generate` creates them `EMPTY`, and creating one without `EMPTY` needs approval because ClickHouse runs its query at once. Clickbox refuses `DEPENDS ON` with a view that your migrations do not manage, which ClickHouse accepts and then never refreshes.
- 3278474: `clickbox check --performance` lists filters that cannot use their table's sorting key, for a whole project or in CI. These are the notes that the editor shows. They never change the exit code, and `--json` puts them in a separate `notes` field. Output without the option is unchanged.
- 188e714: Accept `Enum`, `Enum8` and `Enum16` query parameters, such as `{status:Enum('open', 'closed')}`. The parameter's type is a union of the names, and any other value is refused before a request is sent. Values match by name, even when the column numbers its names differently. Upgrade both packages together. A use that depends on the number, such as `<` or `CAST(… AS Int8)`, is reported as an error, and so is a name that is a number, such as `'1'`. Inserts still refuse `Enum`.
- c8ea038: `clickbox explain query.sql --params '{"workspaceId":"42"}'` shows how many parts and granules a query would read from each table on the server in `CLICKBOX_URL`, and which indexes apply. It plans the query without running it, and refuses queries whose subqueries ClickHouse would run to plan them.
- fc1984a: `migrate generate` and `migrate revert` support materialized views with `REFRESH` and without `APPEND`. A new query or schedule changes the view in place. When the table that the view replaces changes, the migration drops the view, changes the table and creates the view again. Creating such a view on an existing table needs `--allow-destructive`.
- e9c8657: Return `JSON` columns with limits or `SKIP`, such as `JSON(max_dynamic_paths = 8, SKIP debug)`, from queries. They have the type `unknown`, like plain `JSON`. A column with typed paths, such as `JSON(user.id UInt64)`, still needs a projection.
- 36c14c3: Accept `JSON` columns with parameters in migrations and adoption, such as `JSON(max_dynamic_paths = 8, user.id UInt64, SKIP debug)`. Changing the parameters of an existing column is refused, because ClickHouse can delete stored values or leave the column unreadable.
- 0b0b50c: Support materialized views with `REFRESH` and without `APPEND` in hand-written migrations. Each refresh replaces the whole `TO` table, so creating such a view needs approval. While it exists, Clickbox refuses changes and inserts to that table, because ClickHouse can undo them without an error. Drop the view, change the table and create the view again in one migration. This needs a database with the `Atomic` engine, so it does not work on ClickHouse Cloud.
- e71c4f7: `migrate plan` prints a token for every plan that has something to apply, not only for sensitive changes. Pass it to `migrate apply --confirm` to run exactly the plan you reviewed: `apply` refuses if the SQL or the target has changed. Plans without sensitive changes still apply without a token. With `--json`, the token is in the new `token` field, and `confirmation` is still present only when the plan needs approval.
- b1265c2: `migrate rebase` works in projects where a migration has waited for a backfill. It refused every rebase from then on. A migration that has its own `requires.json` still has to be moved by hand, and `rebase` links to the steps. If other migrations are still pending, `rebase` names them and links to the steps that keep the order.
- 70a85b6: Refuse to change a self-hosted database that uses the `Replicated` engine and has more than one replica. Clickbox creates plain tables, so their rows and the migration history existed on only one replica, without an error. This also applies if only the journal is in such a database. If Clickbox cannot count the replicas, it refuses too, so the deploying account now needs `SELECT` on `system.database_replicas` for such a database, even with one replica. Read-only commands still work and print a warning, as does a database with one replica. The [migration reference](https://clickbox.dev/docs/migration-reference#replicated-databases) explains how to check for split rows and return to one replica. ClickHouse Cloud is not affected.
- d68a58f: The language server notes filters that cannot use their table's sorting key, for example `WHERE lower(name) = 'x'`. The note comes from your schema alone and never contacts your server. Silence it with `-- clickbox-ignore sorting-key`, or turn notes off with `clickbox.performanceHints`. Hovering a table now shows its sorting key.
- 56d2b05: Queries, commands and bulk inserts from `.sql` imports now send a query ID that starts with `clickbox-` and a hash of the file's text, so you can find a file's queries in `system.query_log`. The ID contains no path or parameter values, needs no extra permission and leaves `log_comment` alone. Upgrade both packages and rebuild your bundle to get it.

### Patch Changes

- 73af9fe: Compare pull request benchmarks with the commit the branch started from. `clickbox bench` used the latest commit on the base branch, so changes made there after branching showed up as regressions or improvements. In a shallow clone it now stops and asks for the full history. `--compare` works as before.
- f962155: `clickbox check --source desired` accepts materialized views with `REFRESH` and without `APPEND`. It failed with "No table … exists at this point", even if `schema/` had that table. `--compare` now also reports how a change reaches such a view, instead of calling the view unsupported.

  Views with `REFRESH` can also come before their tables in `schema/`. This failed with "Could not load saved schema".

- f962155: Show the row type of every query in the editor. The hover on `SELECT` and the inline type hints were missing if the query returned an enum, an IP address, `JSON`, `UInt256` or another type that parameters cannot have.
- 187ef16: `migrate rebase` lists backfills that have started but are not verified, so you can finish them before you apply the migration. When it refuses a migration that writes rows and waits for a backfill, it now names the backfill and links to the steps for moving it by hand.
- e781ed3: Protect managed tables that an unmanaged view with `REFRESH` and without `APPEND` replaces. ClickHouse can undo a change to such a table without an error, so `migrate plan` and `migrate apply` now refuse it and name the view. `schema diff` names the view after a refresh, and `schema accept` asks you to drop it first. `migrate adopt` refuses such a table without its view, and skips the temporary tables of refreshable views instead of stopping on them.
- 9cc56af: Check and adopt materialized views with a named `DEFINER` or `SQL SECURITY NONE`. The offline check failed before, because the embedded ClickHouse has no such user or privilege.
- 657ad44: Link to the Clickbox SQL extension on the VS Code Marketplace from the npm page.

## 0.7.0

### Minor Changes

- a44f774: Generate and accept `ADD COLUMN` with the full declaration: `DEFAULT`, `MATERIALIZED`, `ALIAS` and `EPHEMERAL` expressions, comments, codecs, statistics, settings and a TTL. Generated columns are added in an order that lets one use another. Adding a column with a TTL to a table from an earlier migration needs approval, because ClickHouse replaces expired values. `migrate plan` warns when ClickHouse before 26.8 would ignore the statistics or settings of an added column.
- bc14b21: Change the codec and comment of an existing column, and the comment of an existing table, in hand-written migrations and with `migrate generate`, `schema accept` and `schema restore`. `migrate check` names a codec or setting that ClickHouse refuses. `migrate generate` can also widen a column whose default is an expression.
- d1ec7c0: Add, replace and drop indexes on existing tables, in hand-written migrations and with `migrate generate`. `migrate plan` warns that a new index covers only new and merged rows, and that queries may be slower without a dropped one. A skipped `ADD COLUMN IF NOT EXISTS` for a field of a `Nested` column, or with a quoted function name, no longer shows false drift on columns with aggregate states.
- 873cc44: Change and reset the settings of an existing table, in hand-written migrations and with `migrate generate`. `schema accept` can record changed settings, and `schema restore` can undo them. Changing a setting of a `Memory` table can delete rows, so that needs `--allow-destructive` to generate and approval to apply. `migrate generate` can also rename a column if a TTL uses a field of it.
- 826b107: Set, change and remove the TTL of an existing table or column, in hand-written migrations and with `migrate generate`. Setting a TTL deletes what has already expired, so it needs `--allow-destructive` to generate and approval to apply, unless the same migration created the table.
- 69de0a8: Change the query of a materialized view in place with `ALTER TABLE … MODIFY QUERY`, in hand-written migrations and with `migrate generate --preserve-history`, `schema accept` and `schema restore`. The view is no longer dropped, so no insert is missed. Clickbox refuses a new query that returns a column its `TO` table does not have, which ClickHouse accepts and then ignores.
- 1f7fb71: Accept the table clauses that real MergeTree tables use in `CREATE TABLE`: codecs, comments, TTLs, indexes, projections, constraints, settings, key expressions, computed columns and defaults with expressions, on Summing, Aggregating, Collapsing and VersionedCollapsing tables too. Settings and TTLs that place data on a disk or storage policy are refused by name. `migrate generate` names the clauses it cannot change yet, `migrate plan` warns about settings the server does not know, and redundant parentheses in keys no longer appear as drift on ClickHouse 26.3. Widening a column that another column's expression, a TTL, a constraint, a projection or an index expression uses is now refused, because the expression could then change its result or make inserts fail.
- ad91f2e: Accept the queries that real incremental materialized views use: expressions, functions, `WITH`, subqueries, joins, `ARRAY JOIN` and window functions, and `CREATE MATERIALIZED VIEW IF NOT EXISTS`. Offline checks follow every table and column a view uses, and refuse a rename or drop that would break it. They also refuse a view whose results ClickHouse cannot write to its `TO` table.

### Patch Changes

- f03f5ac: `migrate plan` and `migrate apply` no longer fail when another session is creating or dropping a view at that moment. If the account cannot read the definition of a view or proxy table, Clickbox now names it and asks for the `SHOW` privilege. Before, it could overlook an ordinary view.

## 0.6.0

### Minor Changes

- 54d0028: Plan bounded historical backfills by calendar partition or typed range, estimate source volume and verify each batch. Run independent copies and grouped counts with bounded concurrency, inspect progress and reconcile individual uncertain inserts.
- 9159761: Test ClickHouse pipelines with disposable databases, SQL fixtures, managed migrations and backfills, and result comparisons. Use `clickbox/testing` with promises or `clickbox/testing/effect` with scoped Effect layers.

### Patch Changes

- 58cb948: Continue one schema replay through a whole command instead of starting again for each check, so uncached `migrate plan`, `migrate apply`, `schema push`, `schema accept` and `schema restore` finish sooner. The live target is still read again before and after every apply. Commands also start faster and check the server version without delaying the first request.
- d6a5871: Detect replaced managed tables by UUID on new project journals. Review and accept replacement identities separately from schema changes.
- 55ec3c1: Stop a migration that drops, renames or changes a table when a view reads it through `merge()` with an empty database name, or when a view or `Merge` table matches it with a pattern that JavaScript reads differently from ClickHouse, such as `[[:digit:]]`.
- 6ab67d9: Reuse cached DDL snapshots during migration planning and verification, batch consecutive column additions in chDB, and keep dependency and approval requests bounded as projects grow.
- af0a147: Name the clauses and columns that make a migration unsupported instead of blaming an unrelated DEFAULT or giving a general message. Explain parser limits, unsupported ALTER actions and names that need quoting. Syntax errors give the line and column and no longer quote the SQL, which could contain a password.
- e176133: Restore missing columns in order, reset extra MergeTree settings and replace drifted materialized views whose live queries cannot be replayed locally.
- 64323b7: Stop migration and backfill commands failing with "Cannot verify complete journal visibility" while other projects write to the same journal.
- 92b0f71: Compare live and recorded definitions by structure. Setting order, `AggregateFunction` state versions, inferred view column types and local database names after `JOIN` no longer appear as drift between ClickHouse versions. An explicit `auto_statistics_types = ''` or `default_compression_codec = 'LZ4'` on a live table is now reported instead of ignored.
- 203009c: Record a failed attempt when ClickHouse rejects a CREATE and nothing was created, so the migration can be corrected and applied again. `migrate resolve` clears earlier blocked attempts from the query log.
- e18aebf: Stop a migration that renames, drops or changes a table when an unmanaged materialized view reads that table through a join, subquery, `WITH` or `IN`. Before, only the table that triggers the view was checked. Adding a column is also stopped when an unmanaged view may fail or change once the table has another column, for example with `IN (SELECT * FROM t)`, `UNION ALL SELECT * FROM t` or `tuple(*)`.

## 0.5.0

### Minor Changes

- e4b95c5: Benchmark SQL locally and compare query results, resource usage and ingestion against a Git revision with `clickbox bench`. Define typed workloads with `clickbox/bench` and publish a single updating GitHub pull request report.

## 0.4.1

### Patch Changes

- 23b8007: Resolve completed seed inserts and backfill batches from ClickHouse query logs, report visible running batches, and allow retries after proven pre-execution failures.
- ee7a1c8: Link to clickbox.dev from the npm homepage and documentation links for both packages.
- e106745: Document the supported ClickHouse Server range. Live CLI commands warn and continue when a server is outside the tested range or its version is unknown.
- 538bda4: Preserve materialized view security clauses during adoption and deployment, verify named definers and identify unsupported inner tables by their owning view.
- 47a9b0c: Refuse incomplete journal reads and require database-wide table visibility for adoption without an explicit object list.

## 0.4.0

### Minor Changes

- 79e5eb0: **Action required:** removing a materialized view's definition no longer generates `DROP VIEW` with `--allow-destructive` alone. Name the view with `--drop-view <name>`, as `--drop-table` already works for tables. This also applies to `migrate revert` and the `schema` commands.

  `migrate apply` now waits for a column type rewrite that the server continues after the connection is lost, for example behind a proxy with an idle timeout or after 30 minutes without a response. It records the statement once every stored part holds the new type. `migrate resolve` proves a finished rewrite the same way and no longer needs a query log entry, and `schema accept` can record an integer widening that was made directly on the server.

  Migrations are checked more strictly before they change a table. `plan` and `apply` stop when an ordinary view, or a `Buffer`, `Merge` or `Distributed` table, reads a table that a pending statement renames, drops or alters. A confirmed `apply` checks before each statement that its table is still the one that was approved. Renames and column changes in a database without table UUIDs are refused before the first statement instead of part way through. Column `TTL` clauses are rejected like table `TTL`.

  `check --compare` no longer exits 2 without an explanation. A view that cannot be assessed is reported as a `CB3002` error, and only when the change reaches it. Tables with replicated engines are compared with `history` on their whole definition, not only their columns.

  Other fixes:

  - Tables and databases named `engine` are handled when adopting from ClickHouse Cloud and when generating changes.
  - A mistyped `CLICKBOX_URL` parameter is named in the error instead of being reported as a failed request.
  - Read-only commands such as `migrate status`, `plan` and `schema diff` time out after 30 seconds instead of an hour when the server stops answering.
  - The TypeScript mapper stays running when a schema directory cannot be watched, and reports an invalid `source` option on the option itself.
  - A migrations directory named `schema` is rejected when saved definitions are used, instead of being read as the definitions.

### Patch Changes

- a9ae4d5: `migrate adopt` now adopts `ReplacingMergeTree` tables, with or without a version column, including Cloud's `SharedReplacingMergeTree`. Migrations could already create these tables, but adoption refused them. When a table has non-default `SETTINGS` or a table comment, adoption now names that table in the error instead of the baseline file.
- 3b49ee7: A backfill batch that ClickHouse rejects because the account lacks a grant on the destination no longer blocks the job as an unknown outcome. ClickBox records the batch as failed, names the missing grant, and runs that batch again on the next `backfill run` or `backfill resume`, as `migrate apply` already does for a rejected migration.
- c529094: Internal: split the application impact analysis and the engine error reasons into modules without Node-only imports, so the browser playground runs the same contract comparison, view review and migration planner as `clickbox check` and `clickbox migrate generate`. CLI behaviour is unchanged.
- a53e8d6: `schema accept`, `schema restore` and `schema push` now name the table or view whose live definition or generated change falls outside the supported subset, instead of an internal `migration.sql#00000001` path.
- 01851c6: `migrate apply` now names the missing database when the `journal` setting in `clickbox.config.ts` points to a database that does not exist. Previously it reported a failed ClickHouse request and suggested checking credentials. Create the journal database before the first apply. Clickbox still creates only the default `clickbox` database.

## 0.3.0

### Minor Changes

- baa5662: **Action required:** `@clickhouse/client` is now a peer dependency of `clickbox` (`^1.26.0`) instead of a bundled exact version. Add it to your application's dependencies if it is not there already, for example `npm install @clickhouse/client@1.26.0`. Clickbox now uses your copy of the client, so error and tuple parameter checks work with any compatible client version.

  Run migrations, drift checks, adoption and backfills against ClickHouse Cloud. Cloud reports `ENGINE = MergeTree` tables as SharedMergeTree. Clickbox reads the default Cloud arguments as the portable `MergeTree` or `ReplacingMergeTree` engine, so applied migrations no longer show as drift and adopted baselines work on Cloud and self-hosted servers. Approval tokens stay valid when `plan` and `apply --confirm` reach different replicas, and journal reads see the latest acknowledged events. Existing confirmation tokens change, so replan before confirming.

  `query.stream()` and `run()` now reject with `DatabaseRejected` and the server's error when ClickHouse 25.11 or later fails part way through a result. Previously the stream could yield rows decoded from the error text and then report a transport failure. Older servers behave as before.

  CLI migrations and backfill batches no longer fail after 30 seconds while ClickHouse is still running the statement. The CLI waits up to an hour without a response and keeps the connection active with progress headers. Override this with `?request_timeout=<ms>` in `CLICKBOX_URL`.

- cce70a6: Check queries and typed inserts against saved schema definitions, refresh editor types on save, and compare application contracts with migration history or live ClickHouse.
- 24d2101: Generate native migrations for literal defaults, same-signed integer widening on non-key MergeTree columns, explicit table renames and approved table drops. Replay partitioned tables and explicit primary keys, report rebuild requirements, and verify sensitive changes against live table identities.

## 0.2.0

### Minor Changes

- a10a8c7: Delegate SELECT semantics to ClickHouse and chDB. Check existing schema snapshots, use native bindings in nested expressions, verify optional result contracts and decode additional RowBinary types. Dynamic projections and reader-only fields use conservative TypeScript types.

  Raw `query()` results now use `Record<string, unknown>` because binary readers can return values outside the input union. SQL imports pin `join_use_nulls` to 0 by default. Set `CLICKBOX_JOIN_USE_NULLS=1` for analysis and loading if the application requires nullable outer joins.

- 483df5f: Support typed SQL imports for funnels, retention, session gaps, usage reports and trace analysis, including selected window functions, parametric aggregates and date gap filling.

### Patch Changes

- 74e1cea: Clear all outstanding backfill pause requests with one resume, even when two pause commands overlap.

## 0.1.0

### Patch Changes

- bd2bc0d: Ship the first coordinated release of the Promise runtime, Effect adapter, SQL mapper and standalone CLI.
