# Configuration

Clickbox needs very little configuration. A connection URL selects the database, one entry in `tsconfig.json` enables typed imports, and an optional config file moves the migrations directory or the journal, the table that records which migrations have run.

The mapper is the part of `clickbox-cli` that gives TypeScript the types for each `.sql` file.

## Environment variables

| Variable | Used by | Purpose |
| --- | --- | --- |
| `CLICKBOX_URL` | CLI, mapper, language server | HTTP URL of the database, such as `http://user:password@localhost:8123/my_database` |
| `CLICKBOX_SCHEMA` | CLI, mapper, language server | Path to a [schema export](checks.md#check-against-a-schema-export) to analyze against, relative to the project config |
| `CLICKBOX_JOIN_USE_NULLS` | Analysis, loader, bundler | Sets [`join_use_nulls`](native-sql.md#parameters-and-settings) to 0 or 1 for SQL imports. Defaults to 0. |
| `CLICKBOX_SAMPLES` | Analysis | JSON object of [sample parameter values](native-sql.md#parameters-and-settings) for dynamic queries |

Your application does not read these. It creates its own `@clickhouse/client` instance and passes it to each query.

### How `CLICKBOX_URL` is used

The variable means different things to different tools, so that a development shell cannot turn a check into a live operation by accident.

| Tool | Behaviour |
| --- | --- |
| `clickbox bench` | Ignores the URL and starts a local Docker container |
| `clickbox dev` | Ignores the URL and runs a local Docker container. Sets the variable for the command after `--`. |
| `clickbox check` | Uses it only for live analysis: `--live`, `--source live`, `--compare live` or a mapper `source` of `live`. Offline is the default. |
| `clickbox explain` | Requires it, and plans the query on that server without running it |
| `clickbox insights` | Requires it, and reads the query log of that server for the database it names. With `--suggest`, benchmark files do not get it. |
| `clickbox migrate`, `schema`, `backfill`, `rebuild` | Commands that read or write the target require it. `migrate init`, `create`, `generate`, `check` and `revert` work offline, and so does `backfill create`. `rebuild create` uses it only if it is set. |
| Mapper and language server | Use live analysis when the variable is set and no `source` option is configured |

Append query parameters to adjust the connection, for example `?request_timeout=600000`. See [long-running statements](recovery.md#long-running-statements). A parameter the client does not recognise is rejected before any request is sent, and the error names it. `clickbox insights` does not name it, because its output is meant to be shared.

Clickbox ignores `log_level`, because the client's logs contain SQL and parameter values. It still works for clients that your application creates.

Keep credentials in your shell or a secret manager, not in committed files. Use a read-only account for checks and editor analysis, and a separate account with DDL rights for migrations.

### Settings of the account

Some ClickHouse settings leave out rows without an error, for example `limit`, `offset`, `page`, `final`, `additional_table_filters`, overflow modes such as `read_overflow_mode = 'break'`, and the query cache. So Clickbox sends the default of ClickHouse with everything it reads, whatever your user, its settings profile or `CLICKBOX_URL` say. This also applies to queries that you analyze or explain on a server. Clickbox refuses queries with a `SETTINGS` clause. Your migration statements keep the settings of your user. `clickbox insights` handles [its own settings](insights.md).

If the server does not let the account change such a setting and it has another value, every command that reads from the server stops before it changes anything. This is also true for a high value such as `limit = 1000`. The error names the setting and the value to set, for the account or in its settings profile. A setting that is locked at its default is fine.

ClickHouse 26.8 and later also have the setting `filter`, which nobody can turn off for a single request. If your user has one, the commands that read the migration history stop and ask you to remove it. `clickbox check`, `clickbox explain`, `schema pull --external`, `migrate adopt` without `--apply` and live analysis in the editor do not read the history, so they do not notice it, and it can hide rows from them.

## TypeScript configuration

Typed SQL imports are enabled by one `contentMappers` entry, which [`clickbox init`](imports.md#configure-typescript) adds for you.

```json
{
  "contentMappers": [
    {
      "package": "clickbox-cli",
      "extensions": [".sql"],
      "options": {
        "migrations": "db/migrations",
        "source": "desired"
      }
    }
  ]
}
```

| Option | Default | Purpose |
| --- | --- | --- |
| `migrations` | `migrations` | Migrations directory, relative to this config file |
| `source` | not set | `desired`, `history` or `live`. See [preview saved schema changes](editor.md#preview-saved-schema-changes). |

Both options are optional. The mapper and the SQL language server read them from the same entry.

## Project configuration

The CLI loads an optional `clickbox.config.ts` from the working directory, or from the selected project root for `clickbox check`, `bench`, `ci` and `insights`.

```ts
import { defineConfig } from "clickbox";

export default defineConfig({
  migrations: "db/migrations",
  journal: "ops.migrations",
  benchmarks: {
    directory: "benchmarks",
    iterations: 10,
    warmup: 2,
    thresholds: { duration: "25%", memory: "25%", rowsRead: "25%" },
    failOnRegression: false,
    failOnChange: false,
  },
});
```

| Option | Default | Purpose |
| --- | --- | --- |
| `migrations` | `migrations` | Migrations directory, relative to the config file. `schema/`, `external/` and `backfills/` are its siblings, so do not name the migrations directory `schema` if you keep saved definitions. The same goes for `seed/`, the [sample data for local development](dev.md#add-seed-data). |
| `benchmarks` | Defaults shown above | [Benchmark](benchmarks.md) directory, paired iterations (4–1,000), warmups (1–100), thresholds and CI enforcement |
| `dev` | `{ version: "26.8" }` | ClickHouse release or exact version for [`clickbox dev`](dev.md#match-your-production-version). Needs `clickbox-cli` 0.9.0 or later. |
| `journal` | `clickbox.migrations` | Journal table as `database.table`. Create a custom journal database yourself first. The default database is created on first use. |

The file is trusted code that the CLI imports, so use it only in projects you trust. It needs a Node.js version that can import TypeScript, which Node.js 24 does. If you set `migrations` here, set the same path in the mapper's `options.migrations` so the CLI and the editor agree.
