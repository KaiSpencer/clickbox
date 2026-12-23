# Local development

`clickbox dev` runs a local ClickHouse for your project. It creates your tables from `schema/` or `migrations/`, loads sample rows from `seed/` and applies schema changes when you save them. The command needs `clickbox-cli` 0.9.0 or later, Docker running on your machine, and [table definitions](migrations.md) in one of those directories.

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

If your project has a `schema/` directory, `clickbox dev` uses that and ignores your migrations. [`migrate check`](migrations.md#generate-a-migration) tells you when the two disagree. Without it, `clickbox dev` [runs your migrations](#use-only-migrations). The choice is made at the start, so restart after you add or remove `schema/`. That can need a [reset](#reset-the-database).

Save a file in `schema/` or `external/`, and Clickbox compares it with what the local database has.

| Your change | What happens |
| --- | --- |
| Keeps every row, such as a new column, table or view | It is applied at once |
| Loses or rewrites rows, needs a new table or removes a view, such as a removed column or another `ORDER BY` | Nothing changes. Clickbox says why and waits for you to [reset](#reset-the-database). The same goes for any change that Clickbox cannot plan. |
| Is not valid | Nothing changes. Clickbox shows the error and waits for the next save. |

After each valid schema change, your queries are checked against the new schema, as with [`clickbox check --source desired`](checks.md#preview-a-schema-change). Saving only a query does not start a check. The [editor](editor.md) and TypeScript do that.

A new materialized view only processes rows that arrive after it, unless it has a `REFRESH` schedule. To fill it from the seed data, reset the database.

If you made a table or column in the local database yourself and then add it to a definition, Clickbox names it and changes nothing. To continue without a reset, remove or rename it and restart `clickbox dev`. If you changed the type of a column yourself, the same happens when a definition gives that column another default. To continue without a reset, change the type back, which can change values that do not fit it.

`clickbox dev` writes no migrations. When the definitions are ready, run [`npx clickbox migrate generate <name>`](migrations.md#generate-a-migration).

## Use only migrations

Without a `schema/` directory, a new local database gets `external/`, then all your migrations in order, then `seed/`. When you save a migration, Clickbox compares its statements with those that built the local database.

| Your change | What happens |
| --- | --- |
| New statements at the end that only add something, such as a column, a table, a view or rows, in a new migration or in the one you are writing | They run at once, as written. An `INSERT` runs once. A `DROP … IF EXISTS` of a table, view or column that your migrations never created does not run, because it could be your own. |
| A new statement that drops, renames or rewrites something, except `DROP INDEX`, or that changes a table setting | Nothing changes, and Clickbox offers a [reset](#reset-the-database). This holds even if the tables would look the same afterwards. |
| Earlier statements are edited, removed or squashed | The change is applied in place if everything from the first edited statement on only creates tables or ordinary materialized views, or adds or changes columns without rewriting rows. If there is an `INSERT`, a view with `REFRESH` or a statement from the row above from there on, before or after your edit, Clickbox offers a [reset](#reset-the-database) and names it. |

The same rule applies to all statements when a project starts or stops using `schema/`. Comments and spaces do not count as an edit.

`clickbox dev` never deletes or rewrites local rows by itself, except in a reset. Rows from an `INSERT` in a migration follow the engine of the table, also when they arrive through a materialized view. A `ReplacingMergeTree` can therefore replace an existing local row, as it does for rows from your application.

A reset is only about your local rows, so the migration can still be right. [`migrate plan`](migrations.md) shows what it does to a real database. `clickbox dev` keeps no migration journal and does not know which migrations you have deployed.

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
- `--reset-on-change` resets without asking for every valid schema change that Clickbox cannot apply in place. That deletes all rows even for a small change, such as a removed view. With migrations, more edits need a reset than you may expect. For example, a formatter that changes the case of keywords in an old migration deletes all local rows if an `INSERT` follows. So does adding a `schema/` directory if your migrations have an `INSERT`. A changed seed file alone never causes a reset.

If a change fails, nobody may know which part of it ran. Clickbox then applies nothing more until you reset, even with `--reset-on-change`.

## Keep or remove the data

Local rows stay until you reset or remove the database, except in tables with the `Memory` engine. ClickHouse empties those when it stops, and a later run does not load their seed files again. The address and password stay the same between runs unless another program takes the port.

```sh
npx clickbox dev list
npx clickbox dev remove
```

`list` shows the development databases of all projects on this machine. `remove` lists this project's container and data, asks, and deletes them.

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
- A default or another literal can have bytes that are not UTF-8, such as `'\xFF'`. ClickHouse does not return them as they are, so Clickbox cannot compare such a definition. It offers a reset when one changes, or when it is new in `schema/`.
- Changes to `clickbox.config.ts` need a restart.
