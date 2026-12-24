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
- For a materialized view, include its destination, and either select its source or [pull it as an external contract](#tables-you-do-not-manage) first.
- A table that a view [replaces on a schedule](migration-reference.md#views-that-replace-their-table) can only be adopted together with that view, because each refresh gives the table a new identity. This needs a database with the `Atomic` engine. If the view is in another database, use `--table` to select other objects.
- An object with a key that ClickHouse [hides](drift.md#keys-and-passwords), such as a view with `HMAC`, cannot be adopted or pulled, because Clickbox does not know the key.
- Full adoption skips the temporary tables that ClickHouse makes for a refresh, named `.tmp.inner_id.<uuid>`, and lists them. A server crash can leave one behind.
- Database qualifiers are removed, so the target database can have a different name in each environment.
- Verification compares server-rendered definitions conservatively. A formatting or version difference can need review even when the schemas are equivalent.

## Ordinary views

Adoption includes [ordinary views](migration-reference.md#ordinary-views). If you use `--table`, also select everything that the view reads.

ClickHouse keeps the columns and types that a view had when it was created, so a view can be older than its tables. If a view still returns an old type, or a column that its query no longer returns, adoption stops and prints a `CREATE OR REPLACE VIEW` statement for each such view. Replacing a view changes what its readers get, so review the statements, run them yourself and adopt again. A view that only misses newer columns is adopted as it is.

Some views cannot be managed, such as those with query parameters or `SQL SECURITY`. See [what is not supported](migration-reference.md#ordinary-views).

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
