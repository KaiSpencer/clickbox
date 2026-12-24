# Development server design

`clickbox dev` runs a local ClickHouse for one project. The public guide is [dev.md](../dev.md). This page explains the design.

The code is in [packages/cli/src/dev](../../packages/cli/src/dev).

## What exists

| Command | Effect |
| --- | --- |
| `clickbox dev [-- command]` | Start the server, create the objects in `external/` and in `schema/` or the migrations, load `seed/`, then run the command with `CLICKBOX_URL` set |
| `clickbox dev --reset` | Delete all local rows and create the database again |
| `clickbox dev --reset-on-change` | Do that for every valid schema change that is not applied in place |
| `clickbox dev url` | Print the address of the running database |
| `clickbox dev list` | Show every development database on this machine |
| `clickbox dev remove [--yes]` | Delete this project's container and data |

`dev: { version: "26.3" }` in `clickbox.config.ts` selects a release or an exact version. The default is the reference release. Each release has its own data volume.

## Apply every save

[loop.ts](../../packages/cli/src/dev/loop.ts) looks at `external/` and at `schema/` or the migrations four times a second and acts once the files stop changing. File events are not used, because they stop when a directory is replaced, as a Git checkout does. An edit that arrives while another one is applied changes the files again, so the next round picks it up.

Each round takes one copy of the contents of all files ([files.ts](../../packages/cli/src/dev/files.ts)) and starts once two copies in a row are equal, because a single copy can mix two versions. Reading, planning and the query check use only that copy, so they always describe the same save. The files are compared with it again right before the first write, and once more right before the first statement that changes the database or deletes it. If they differ by then, the round is dropped, the history says again what the database holds, and the files are read afresh. A directory or file that exists but cannot be read makes the save invalid. It never counts as deleted. The same goes for a link to one of its own parent directories, which would never end. The start of a session does the same, because downloading the image can take minutes. Several quick saves can end up in one round.

`inPlaceChanges` in [desired.ts](../../packages/migrations/src/desired.ts) compares the last applied statements with the saved ones. It uses the planner behind `migrate generate`, including the replay that proves the result. The outcome decides what happens:

- **Every row stays as it is:** the statements run at once. This also holds between two sessions. A changed query in a materialized view counts as safe, because the stored results do not change. So does a changed schedule or query of a view that replaces its table at each refresh. That table holds only the result of the view, which any refresh replaces, and a reset would delete all other rows as well. The command says that the next refresh may come sooner.
- **Rows or values would be lost or rewritten, or the planner refuses:** nothing changes, and the command says why. A deleted materialized view also waits. The database is changed only by a reset, never by copying rows. A possible rename counts as a loss, because only the user knows whether it is one.
- **The files are not valid:** nothing changes and the session goes on.

After each valid save the project's queries are checked against the same definitions, as `clickbox check --source desired` or `--source history` does. Saving a query does not start a check, because the editor does that.

A reset always deletes all local rows, so it needs a decision:

- In a terminal without a command after `--`, it is `r` and Enter. A single key is too easy to press by accident. It only counts as the answer to an offer, and only if the files, including those in `seed/`, are the same as in that offer. At any other moment it leads to a question first. A terminal sends whole lines, so an `r` typed before the offer counts if the user presses Enter after it.
- With a command, the command may read the terminal, so there is no key. The user stops it and runs `clickbox dev --reset`.
- `--reset-on-change` decides in advance.
- A background job such as `clickbox dev &` has no key either, because the system suspends a background job that reads the terminal.

A change to `dev.version` or `migrations` in `clickbox.config.ts` needs a restart.

## Use migrations without `schema/`

`sourceOf` in [files.ts](../../packages/cli/src/dev/files.ts) decides once, at the start. An existing `schema/` directory wins, even an empty one, which is then refused as in every other command. If it appears or disappears during a session, every save is refused until it is back as it was, or until a restart. Otherwise a Git checkout that removes it for a moment could lead to a reset.

The history holds the statements that the database was built from: `external/`, then every statement of every migration. `migrationChanges` in [desired.ts](../../packages/migrations/src/desired.ts) compares that list with the saved one. It ignores comments, white space and a final `;`, because a second statement in a file changes those of the first.

- **The old list is a prefix of the new one:** only the rest is new. It runs as written, except for `IF NOT EXISTS`, which is explained below, and for a `DROP … IF EXISTS` of a table, view or column that no migration creates, because that could belong to the user. An index or a projection holds no rows of its own, so it is dropped. The rest runs only if each statement in it is of a kind that `keepsRows` lists as harmless and has no impact on data. The [table below](#which-new-statements-run) has the reason for each kind. The list must decide every kind, or it does not compile, and a kind that is missing at run time needs a reset. An `INSERT` always counts as keeping rows. What the engine of the table does with them later, such as replacing an older version, is the rule of that table, as for the rows of an application. The same goes for tables that it reaches through a view. A statement that changes such a rule needs a reset. Many settings of a table can do that, such as the limits of a `Memory` table or insert deduplication, so every change of a setting does. Each statement counts by itself, because dropping and creating a table, or swapping two, leaves the same schema and other rows. For the same reason a rebuild at the end needs a reset.
- **Otherwise** the first statement that differs was edited, removed or added too early, and that always needs a reset.

The second rule is strict on purpose. What an `INSERT` did depends on defaults, on views and on the views behind them, so to prove that an edit gives the same rows would need every rule of ClickHouse. Earlier versions tried, and each review found another case. A needless reset of local data costs little, while a wrong "nothing to do" makes the database useless for tests. The message names the statement and the way without a reset. While it stays edited, further saves do not repeat the offer. The history still holds the old list, so undoing the edit ends the offer.

For `schema/` as well, nothing runs if the database already has a table, view, column, index or projection that the plan would create. Only the user can have made it, and `IF NOT EXISTS` would take it for the planned one. ClickHouse also skips a new column `x` if any column `x.a` exists, because that belongs to a `Nested` column `x`. A later change of its type could then rewrite values. For the same reason, a column that a plan for `schema/` modifies must still have the type that the applied definitions gave it. `MODIFY COLUMN` repeats the type. If the user has widened it, a new default would narrow it again and rewrite the values. And before a statement that is only safe for some engines, the live table must still have the engine that the definitions gave it, and no `TTL` with `GROUP BY`. Only the tables of such statements are looked at, and nothing else about them is compared.

### Which new statements run

The question for each kind is: can it change what a stored row returns, now or after a merge? A merge does different things in each engine, so the list allows a kind either for all engines or only for the ones it names. Any other engine needs a reset, also one that Clickbox does not know yet, and also for a table that is still empty. A table whose `TTL` has a `GROUP BY` combines rows when it merges, so it counts as another engine.

A plan for `schema/` uses the same list for the kinds that depend on the engine: a new column, and a projection that is added or dropped. For the others, the planner decides. It applies three kinds that need a reset in the table below:

- A new default, with a note that it may affect older rows.
- `REMOVE TTL`, with a note that the rows or the values no longer expire. It deletes nothing, while a reset would delete every row.
- Most settings. They change what merges and inserts do from then on.

| Statement | Can it change stored rows? |
| --- | --- |
| `CREATE TABLE`, `CREATE MATERIALIZED VIEW` | No. A refreshable view that replaces the rows of a table that can have some counts as destructive, so it needs a reset. |
| `INSERT` | It adds rows. The engine can then replace or sum older ones, which is the rule of that table. |
| `ADD COLUMN` | No for `MergeTree` and `ReplacingMergeTree`, which keep or remove a row as a whole and never look at the new column. Its default is computed when a row is read, until a merge stores it. **Yes for every other engine.** `SummingMergeTree` deletes a row whose only number is the new 0, and adds up a default as if it had been inserted. `AggregatingMergeTree` and `CoalescingMergeTree` combine columns too. `Memory` has no merges, but no exception either. |
| `MODIFY COLUMN` with a type or default, or `REMOVE DEFAULT` | **Yes.** Rows without a stored value return the new default, and only merges decide which rows those are. So every one needs a reset, also where no row could change. |
| `MODIFY COLUMN … CODEC` | No. The next merge writes the values again, but without loss. Replay refuses the codecs that lose precision, `SZ3` and `Quantized`, because ClickHouse does not enable them by default. |
| `COMMENT COLUMN`, `MODIFY COMMENT` | No |
| `ADD` and `DROP INDEX` | No. An index only holds summaries of rows, and merges ignore it. Files that are left from an older one of that name could give wrong results, so Clickbox looks for them first. |
| `ADD`, `MATERIALIZE`, `CLEAR` and `DROP PROJECTION` | No for `MergeTree`, where a projection only holds copies of rows. Clickbox looks for old files here too. **Yes for every other engine.** ClickHouse does not merge parts with different projections, so an old version of a row stays next to the new one. |
| `REMOVE TTL`, for a table or a column | **Yes.** The next merge would have deleted what has expired, and now keeps it. Which rows are already gone depends on earlier merges. |
| `MODIFY TTL`, for a table or a column | **Yes.** The next merge can delete rows or values. |
| `MODIFY SETTING`, `RESET SETTING` | **Yes.** Some settings decide what a merge or an insert does with rows. |
| `MODIFY QUERY`, `MODIFY REFRESH` | No, except in the table that a view replaces on every refresh. Those rows are only the last result of the view, so Clickbox says it and goes on. |
| `CREATE`, `CREATE OR REPLACE` and `DROP VIEW` of an ordinary view | No, it holds no rows. Its name can belong to something of the user by now, so that is checked right before, as described below. |
| `CREATE DICTIONARY`, `DROP DICTIONARY` | No, but both need a reset for now. |
| Everything else | Yes, so it needs a reset. |

`CREATE OR REPLACE VIEW` deletes whatever has the name, even a table with its rows, and `DROP VIEW` also deletes a materialized view. So Clickbox replaces or drops only an ordinary view, never a table, a materialized view or a dictionary. This applies to `schema/` too.

- **When the change is planned:** the name of a new view must be free, even if a later statement drops the view again. What has the name of a view that is replaced or dropped must be an ordinary view. If not, nothing runs.
- **Right before each statement:** the kind is checked again, and the UUID must be the one found when planning, as in `migrate apply`. A new name must still be free. After each `CREATE`, the new UUID is read for the next statement, and it must belong to an ordinary view.
- **A view that somebody dropped by hand:** a new definition creates it again. A `DROP VIEW` is left out, because without a UUID it could delete something that somebody creates in the meantime.
- **A view that somebody replaced by hand:** it belongs to the definitions, so the next change to it replaces or drops it. That loses its query, but no rows. The history does not keep UUIDs to prevent this, because the user can also replace a view between its `CREATE` and the read of its UUID.

A statement that creates something new by the definitions is sent without `IF NOT EXISTS`, from both sources. Its name was free when the change was planned, so `IF NOT EXISTS` could only hide something that somebody made since then. A refreshable view could then delete the rows of that table. Without it, ClickHouse checks the name and creates the object in one step. `createOnly` in [desired.ts](../../packages/migrations/src/desired.ts) has one rule for tables, views, columns, indexes and projections. Where the definitions already have the name, `IF NOT EXISTS` stays, because the statement must change nothing. It also stays for a column, index or projection in a table that the same change creates, and for an index or projection that the same change drops first. The history keeps every statement as written, so a restart finds no difference. A refused statement changes nothing, so if it is the first one, the database stays complete.

A dictionary is created with `SOURCE(NULL())`, so it is empty. Its source can be another server, a named collection that the local server does not have makes `CREATE DICTIONARY` fail, and a `CLICKHOUSE` source without a user cannot log in to a server with a password. The history keeps the statement as written, so an edit of the source is an edit like any other.

If the first statement cannot run after all, such as while files of an old index are left or if another object has the name of a view, nothing has changed and a reset is offered. If a later one cannot, the change is unfinished.

If `schema/` takes over from migrations, or the other way around, the database needs a reset. The paths in the history tell which source built it.

## Load seed data

[seeds.ts](../../packages/cli/src/dev/seeds.ts) finds the files, and [fixtures.ts](../../packages/cli/src/fixtures.ts) turns each into inserts. Benchmarks use the same code.

- **Only for a new database:** seeds load as the last part of a creation or a reset. Loading them into an existing database could repeat rows.
- **A mistake must cost nothing:** names, tables and SQL files are read before the first write of a reset. Data files are only opened when they load, because they can be large. An `INSERT` into another table than the file name says is refused too. If its target is a function or a parameter, it runs as it is.
- **A failure leaves an incomplete database:** some rows may be there, so only a reset continues. The history says `applied` after the last insert, so `dev url` prints nothing before that.
- **A saved seed file never deletes rows:** the loop watches names, sizes and times in `seed/`, says when seeds load and offers a reset. `--reset-on-change` does not cover it, because no schema change needs the reset.
- **The marker is checked before each insert,** as before every other statement. A seed query can still name another server itself, for example with `remote()`. Seed files are trusted code, like the definitions.

## Never touch another server

- The command takes no address and never reads `CLICKBOX_URL`. It sets the variable only for the command after `--`.
- A container or volume counts as ours only if its label names this project's real path. A matching name is not enough.
- The server listens on 127.0.0.1 with a random password. Docker holds the port and password, so no file in the project does.
- Before the first write through the address, the server must hold a marker with the volume's ID and the project path. This is checked again before every statement, because the container can stop at any moment and another server can take its port. A volume without an ID label is refused before anything starts on it. Only a server without any databases or history gets a marker, and it is written with `docker exec`, which cannot reach another server.
- The container must publish only the HTTP port, and only on 127.0.0.1. Otherwise `clickbox dev` refuses to use it.
- `dev url` makes the same checks and prints nothing until the objects exist.
- Docker mounts a volume by name, so its identity is checked again after the container exists and before it starts.
- `dev remove` lists the exact names first and deletes only what carries this project's label. It checks each volume again just before deleting it, because another one can take the name while the question is open.

## Know what was applied

`clickbox_dev.applied` records `creating` before the first statement and `applied` after the last. A change in place is recorded the same way. In every case that needs the database to be created again, the command offers a reset: a changed definition cannot keep all rows, the last creation or change did not finish, or the history or database is missing. That holds for an empty or missing database too, because the outcome of an unfinished creation is unknown. Even an empty database can get rows at any moment, because an application may still know the address from an earlier run.

If the connection fails during a statement, nobody knows whether ClickHouse ran it. The command says so. At the start it then ends. During a session it applies nothing more until the user asks for a reset, and neither `--reset-on-change` nor an `r` typed before the failure counts as asking.

If the session ends during a change in place, the change gets three seconds to finish. After that it stays unfinished and needs a reset.

An error from the server has the same effect, because it does not prove that nothing changed. This can happen when `dev.version` is older than the embedded engine that checked the change.

A table that somebody drops by hand is not noticed. Tables with the `Memory` engine are empty after every start, as on any server.

`schema push` is not used. It refuses to change an object that no migration created, so it works only once on an empty history.

## Clean up

- An exclusive lock allows one process per project. The system releases it when the process dies. The file is in `~/.local/state/clickbox`, because people delete `.clickbox` to clear its cache. Other users can share the same Docker without seeing this lock, so a container that is already running is never taken over or removed. Every session also creates its own container, and Docker gives the name to only one of them. The volume, port and password stay the same.
- The Docker context is chosen once, at the start. Switching it in another terminal does not send the clean-up to another Docker.
- In a terminal the command shares our process group, because it may read keys. The terminal sends Ctrl+C to both. Otherwise the command gets its own group and signals go to the whole group.
- When the command ends, its remaining processes in that group are stopped too. In a terminal the group can also hold a surrounding script, so only descendants of the command and processes that inherited its `CLICKBOX_DEV_PROCESS` mark count. macOS hides the mark of its own tools, such as `sleep`. If one of those lost its parent, the command names it instead of killing it.
- A process that moved to another group did so on purpose, like a daemon, and is left alone.
- In a terminal, SIGINT is not passed on, because the command has already received it. To stop the command from another process, send SIGTERM.
- A guard process waits for the end of a pipe from the main process. If that ends without a goodbye, for example after SIGKILL, the guard stops the command and the container. Every session has its own container, so the guard never stops one that a new `clickbox dev` uses. A `docker start` that is still under way keeps the pipe open, so the guard acts only after it.

## One server is not a cluster

Replicated engines need Keeper, so the server uses the plain engine instead, as offline replay does. Views run without `DEFINER` and `SQL SECURITY`, because the named users do not exist locally. Both are reported at startup. A view with `REFRESH` runs on its schedule.
