# Local development

`clickbox dev` runs a local ClickHouse for your project. It creates your tables from `schema/` or `migrations/`, loads sample rows from `seed/` and applies schema changes when you save them. The command needs `clickbox-cli` 0.9.0 or later, Docker running on your machine, and [table definitions](migrations.md) in one of those directories. [Using only migrations](#use-only-migrations) needs 0.10.0 or later.

```sh
npx clickbox dev -- npm run dev
```

```text
clickbox: Using the definitions in schema/
clickbox: Starting ClickHouse 26.8
clickbox: Created 3 objects · seeded events (1,000 rows)
clickbox: Listening on 127.0.0.1:51423. Ctrl+C stops it.
```

The command after `--` runs with `CLICKBOX_URL` set to the local database. Clickbox passes signals on to it, returns its exit code and stops ClickHouse when it ends. Your application must read `CLICKBOX_URL` itself. Leave out `--` and the command to run only the database.

`clickbox dev` never connects to the database in your own `CLICKBOX_URL`. It only uses a container that it created for this project, on `127.0.0.1` and with a random password.

## Change the schema

If your project has a `schema/` directory, `clickbox dev` uses that and ignores your migrations. [`migrate check`](migrations.md#generate-a-migration) tells you when the two disagree. Without it, `clickbox dev` [runs your migrations](#use-only-migrations). The choice is made at the start, so restart after you add or remove `schema/`. That needs a [reset](#reset-the-database).

Save a file in `schema/` or `external/`, and Clickbox compares it with what the local database has.

| Your change | What happens |
| --- | --- |
| Keeps every row, such as a new table or view, or a new column in most tables | It is applied at once |
| Loses or rewrites rows, needs a new table, removes a materialized view, or creates, changes or removes a dictionary. Other examples are a removed column and another `ORDER BY`. | Nothing changes. Clickbox says why and waits for you to [reset](#reset-the-database). The same goes for any change that Clickbox cannot plan. |
| Is not valid | Nothing changes. Clickbox shows the error and waits for the next save. If a definition is already invalid at the start, `clickbox dev` exits with the error. |

A new column runs in place only in a `MergeTree` or `ReplacingMergeTree` table, and a projection is added or dropped in place only in a `MergeTree` table. Any other engine needs a reset, and so does a table whose `TTL` has a `GROUP BY`, because its merges could change rows that you already have. For example, a `SummingMergeTree` table deletes a row if all its numbers are 0. If you add a first number column, every older row has a 0 there and disappears at the next merge.

After each valid schema change, your queries are checked against the new schema, as with [`clickbox check --source desired`](checks.md#preview-a-schema-change), or `--source history` without a `schema/` directory. Saving only a query does not start a check. The [editor](editor.md) and TypeScript do that.

If ClickHouse [hides a key](drift.md#keys-and-passwords) in a definition, such as the one in `HMAC`, every change to that table or view needs a reset. So does a new table or ordinary view with a key. When `clickbox dev` prints a statement, it shows `'…'` instead of each quoted value.

A new materialized view only processes rows that arrive after it, unless it has a `REFRESH` schedule. To fill it from the seed data, reset the database.

If you made a table, column, index or projection in the local database yourself and then add it to a definition, Clickbox names it and changes nothing. To continue without a reset, remove or rename it and restart `clickbox dev`. If you changed the type of a column yourself, the same happens when a definition gives that column another default. To continue without a reset, change the type back, which can change values that do not fit it.

An ordinary view with the name of one in your definitions belongs to the definitions. If you replaced it yourself, the next change to it replaces or drops yours, which loses its query but no rows.

If you replaced a table yourself with one of another engine, or gave it a `TTL` with `GROUP BY`, a new column or a change of a projection in that table is refused in the same way. To continue without a reset, undo that and restart `clickbox dev`.

`clickbox dev` writes no migrations. When the definitions are ready, run [`npx clickbox migrate generate <name>`](migrations.md#generate-a-migration).

### If a name is taken during a change

If a table or view is new in your definitions, `clickbox dev` leaves `IF NOT EXISTS` out when it creates it. So if you give that name to a table or view of your own while a change runs, ClickHouse refuses the statement instead of using yours.

- **It was the first statement:** nothing has changed. Remove or rename yours and restart `clickbox dev`.
- **Earlier statements already ran:** the database is incomplete and needs a [reset](#reset-the-database), which also deletes what you created. To keep it, first copy or move it to another database, such as with `CREATE DATABASE kept` and `RENAME TABLE name TO kept.name`.

## Use only migrations

Without a `schema/` directory, a new local database gets `external/`, then all your migrations in order, then `seed/`. After that, only new statements at the end run in place. **If you edit or remove a statement that already ran, or add one before it, Clickbox offers a [reset](#reset-the-database).**

A reset loses the rows that your application wrote. Put rows that should survive in [`seed/`](#add-seed-data), because every reset loads them again.

| Your change | What happens |
| --- | --- |
| New statements at the end that only add something, such as a column, a table, a view or rows, in a new migration or in the one you are writing | They run at once, as written, except that a new table or view is created [without `IF NOT EXISTS`](#if-a-name-is-taken-during-a-change). An `INSERT` runs once. The same goes for a new query in a view, and for dropping an ordinary view, an index or a projection. Some engines need a reset for a column or a projection, as [described above](#change-the-schema). |
| A new statement at the end that creates, replaces or drops a dictionary, drops a table, column or materialized view, renames, swaps or rewrites something, or changes the type or default of a column, a `TTL` or a table setting | Nothing changes, and Clickbox offers a reset. This holds even if the tables would look the same afterwards. |
| A statement that already ran is edited, removed or moved, or a new one comes before it | Nothing changes. Clickbox names the file and the statement and offers a reset. To keep your rows, undo the edit and add the change as a new statement at the end. |
| Only comments, spaces or line breaks change | Nothing happens. |

A new default needs a reset because ClickHouse does not store the default of a new column in rows that it already has. They would return the new value until a merge stores one.

If you undo the edit, the offer goes away and your rows stay. A [table rebuild](migrations.md#when-a-table-needs-rebuilding) swaps two tables, so a new one at the end needs a reset. In a new database it runs as written, with its copy, before the seed files load.

A `DROP … IF EXISTS` of a table, view or column that your migrations never created does not run, because it could be your own.

A project that starts or stops using `schema/` always needs a reset.

`clickbox dev` never deletes or rewrites local rows by itself, except in a reset. Rows from an `INSERT` in a migration follow the engine of the table, also when they arrive through a materialized view. A `ReplacingMergeTree` can therefore replace an existing local row, as it does for rows from your application.

A reset is only about your local rows, so the migration can still be right. [`migrate plan`](migrations.md) shows what it does to a real database. `clickbox dev` keeps no migration journal and does not know which migrations you have deployed.

A [dictionary](migration-reference.md#dictionaries) is empty in the local database, whatever its source is. `clickbox dev` does not connect to the source, because it can be another server. It says so for each dictionary. Lookups such as `dictGet` then return the default values. If you change the source of a dictionary that already exists, Clickbox still offers a reset. With a `schema/` directory, only the dictionaries there are created, because `clickbox dev` does not read your migrations then.

Backfills do not run here. A migration that [waits for a backfill](backfills.md) is applied without it, and Clickbox says so.

## Add seed data

Put one file per table in `seed/`, next to `schema/` or `migrations/`. The file name is the table's name.

| File | Contents |
| --- | --- |
| `seed/events.sql` | One `SELECT` that returns the table's columns in order, or one `INSERT` into that table. An `INSERT` into another table is refused before anything is deleted. |
| `seed/events.csv` | Rows without a header |
| `seed/events.jsonl` or `.ndjson` | One JSON object per line |
| `seed/events.parquet` | A Parquet file |

Files load in the order of their names. Add a number to change it, as in `01_users.sql` and `02_events.csv`. Rows also pass through your materialized views.

These are the formats that [benchmarks](benchmarks.md#create-sample-data) use, so you can copy your sample data files. A `SELECT` with `{offset:UInt64}` and `{size:UInt64}` generates 1,000 rows in five inserts. Use both: with `{size:UInt64}` alone, every insert repeats the same rows.

```sql
SELECT
  number + 1 AS id,
  number % 10 AS workspace_id,
  if(number % 5, 'viewed', 'failed') AS name
FROM numbers({offset:UInt64}, {size:UInt64})
```

For another number of rows, write it in the query, as in `FROM numbers(50000)`.

Seed files load only when the database is created: on the first run, for each ClickHouse release, and on a reset. If you add or change one later, reset the database to load it. If a seed file fails while it loads, the database is incomplete. Fix the file and reset.

[`clickbox check`](checks.md) does not treat files in `seed/` as queries.

> [!WARNING]
> Seed files run as SQL on the local server. Use `clickbox dev` only in projects you trust, and do not commit production data.

## Reset the database

A reset deletes **all** local rows, creates the database again from your definitions and loads `seed/`.

- In a terminal, without a command after `--`, type `r` and press Enter when Clickbox offers it.
- With a command, stop it and run `npx clickbox dev --reset`.
- `--reset-on-change` resets without asking for every valid schema change that Clickbox cannot apply in place. That deletes all rows even for a small change, such as a removed materialized view. With only migrations, it does so for every edit of a statement that already ran. A changed seed file alone never causes a reset.

If a change fails, nobody may know which part of it ran. Clickbox then applies nothing more until you reset, even with `--reset-on-change`.

## Keep or remove the data

Local rows stay until you reset or remove the database, except in tables with the `Memory` engine. ClickHouse empties those when it stops, and a later run does not load their seed files again. The address and password stay the same between runs unless another program takes the port.

```sh
npx clickbox dev list
npx clickbox dev remove
```

`list` shows the development databases of all projects on this machine. `remove` lists this project's container and data, asks, and deletes them. Without a terminal, such as in a script, it needs `--yes`.

Each checkout has its own database, so two Git worktrees do not share rows. Only one `clickbox dev` can run in a project at a time.

## Use other tools

While `clickbox dev` runs, `clickbox dev url` prints the address of the database.

```sh
export CLICKBOX_URL="$(npx clickbox dev url)"
npx clickbox explain queries/events.sql
```

The address contains the password. Commands in this shell that [read `CLICKBOX_URL`](configuration.md#how-clickbox_url-is-used) now use the local database, so close the shell when you are done.

Do not run `clickbox migrate apply` on this database. It already has your tables, and it has no migration journal.

## Match your production version

The local server runs ClickHouse 26.8 by default. Set another release or an exact version in `clickbox.config.ts`, then restart `clickbox dev`.

```ts
import { defineConfig } from "clickbox";

export default defineConfig({
  dev: { version: "26.3" },
});
```

Each release keeps its own data.

## Limits

- One local server cannot replicate data. A replicated table runs as a plain one, and Clickbox says so.
- Views run without their `DEFINER` or `SQL SECURITY` clause.
- ClickHouse Cloud can behave differently from a local server.
- Changes to `clickbox.config.ts` need a restart.
