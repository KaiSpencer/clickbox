# Use an existing database

Bring a database you already run under Clickbox. Adoption saves your current tables and views as SQL files, then records them as the starting point for future [migrations](migrations.md). It copies no rows and runs no DDL on your database.

## Export your schema

Set `CLICKBOX_URL` to the existing database and name the objects you own. Leave out every `--table` flag to export all visible application tables and views in the selected database.

```sh
npx clickbox migrate adopt --table events --table totals --table country_counts
```

Clickbox reads metadata, orders tables before views and replays the exported DDL in disposable chDB. It writes one SQL file per object under `schema/`, a timestamped baseline migration and the project ID. It copies no rows and writes nothing to the target. It refuses to overwrite an existing schema directory or migration history.

Review the object list, because the server can hide objects from your account, and check the generated definitions for sensitive literals and environment-specific details before you commit them.

## Record it on each database

The export includes a baseline, which is a migration that describes the schema you already have. Recording the baseline tells Clickbox not to create those objects again.

Use the same committed baseline and project ID in every environment, and pause schema changes while you verify a target.

| Target | Command | Result |
| --- | --- | --- |
| Existing database that matches the baseline | `npx clickbox migrate adopt --apply` | Verifies the recorded objects and records the baseline without running its DDL |
| Empty database | `npx clickbox migrate apply` | Creates the tables and views, then runs later migrations |
| Missing or mismatched objects | `npx clickbox migrate adopt --apply` | Stops before recording anything. Reconcile the differences, then try again. |

After recording, use `migrate status` and `migrate apply` as usual. Objects outside the baseline stay unmanaged. If a baseline object already exists on a target that has not recorded the baseline, `plan` and `apply` stop before creating the others.

The runner applies the committed migration SQL, not the files in `schema/`. After editing an exported definition, [generate a migration](migrations.md#generate-a-migration) before you deploy.

## Limits

- Full adoption checks database-wide `SHOW TABLES` with `CHECK GRANT`. With narrower permissions, name each intended object using `--table`. Missing or invisible names stop capture.
- Adoption covers one database and the [supported SQL](migration-reference.md#supported-sql). Select specific objects to leave out unsupported engines and ordinary views.
- For a materialized view, include its destination, and either select its source or [pull it as an external contract](#tables-you-do-not-manage) first.
- A table that a view [replaces on a schedule](migration-reference.md#views-that-replace-their-table) can only be adopted together with that view, because each refresh gives the table a new identity. This needs a database with the `Atomic` engine. If the view is in another database, use `--table` to select other objects.
- Full adoption skips the temporary tables that ClickHouse makes for a refresh, named `.tmp.inner_id.<uuid>`, and lists them. A server crash can leave one behind.
- Database qualifiers are removed, so the target database can have a different name in each environment.
- Verification compares server-rendered definitions conservatively. A formatting or version difference can need review even when the schemas are equivalent.

## Tables you do not manage

Capture a table another team or tool owns as a read-only contract so your queries and views can reference it offline.

```sh
npx clickbox schema pull --external --table upstream
```

The definition is written to `external/`. Review the preview before confirming a changed contract. Clickbox never generates deployment DDL for external objects, and unrelated objects stay outside every comparison.
