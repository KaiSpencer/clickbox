# Editor support

Clickbox keeps SQL files as the source of truth, so the editor experience comes in two parts.

- **In TypeScript**, the content mapper links your code to the SQL it imports. This works wherever your editor uses the TypeScript 7.1 language service with [typed SQL imports](imports.md) configured. Until VS Code includes TypeScript 7.1 or later, install Microsoft's [TypeScript 7 extension](https://marketplace.visualstudio.com/items?itemName=TypeScriptTeam.native-preview) as well. Without it, VS Code reports `Cannot find module` on SQL imports.
- **In SQL files**, the optional Clickbox language server adds completion, hover, diagnostics, quick fixes and formatting.

Neither is required to run a query. There is no watcher to keep alive and no generated file to refresh.

## Navigate between TypeScript and SQL

Given this query in `events.sql`

```sql
SELECT name AS label, id
FROM events
WHERE workspace_id = {workspaceId:UInt64}
```

and a caller

```ts Promise
import events from "./events.sql";

const rows = await events.run(client, { workspaceId: 42n });
const label = rows[0]?.label;
```

```ts Effect
import { ClickHouse } from "clickbox/effect";
import { Effect } from "effect";
import events from "./events.sql";

const program = Effect.gen(function* () {
  const db = yield* ClickHouse;
  return yield* db.query(events, { workspaceId: 42n });
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(ClickHouse.layer(client))),
);
const label = rows[0]?.label;
```

- **Go to Definition** on `label` opens the SQL alias. On the argument key `workspaceId` it opens the parameter.
- **Hover** shows the TypeScript property type alongside the ClickHouse type.
- **Find References** on the SQL alias lists the TypeScript reads.
- **Diagnostics** appear as soon as you save. Change the alias and every caller that reads the old name is flagged. SQL analysis errors are reported in the SQL file.

The mapper links explicit output names, aliases and the first occurrence of each named parameter. A `SELECT *` has no individual fields to link, and quoted names and arbitrary expressions are not linked. Rename across languages is deliberately disabled, because renaming an alias, a parameter and a physical column have different consequences.

Actions that start in a `.sql` file, such as Find References on an alias, rely on your editor sending requests for SQL files to the TypeScript language service. Editors differ here. The language server below covers editing inside SQL files.

> [!WARNING]
> Enable content mappers and external code only in a workspace you trust. The mapper replays your local migrations in embedded chDB and, when `CLICKBOX_URL` is set, describes queries on that database.

## SQL language server

Start the server with the CLI you already installed. It speaks the Language Server Protocol over stdio.

```sh
npx clickbox lsp
```

The project needs a `tsconfig.json` whose resolved `contentMappers` include `clickbox-cli`. The server and the mapper share project discovery, so they agree on your migrations and schema.

### VS Code

Install [Clickbox SQL](https://marketplace.visualstudio.com/items?itemName=clickbox.clickbox-sql) from the Marketplace. It starts the server for you.

Open your project as a trusted workspace and open a `.sql` file. The extension finds the `clickbox` executable in the workspace's `node_modules`.

| Setting or command | Purpose |
| --- | --- |
| `clickbox.executable` | Path to the CLI, absolute or relative to the workspace folder, when discovery fails |
| `clickbox.inlayHints` | Set to `false` to hide the type hints beside selected fields |
| `clickbox.performanceHints` | Set to `false` to hide [sorting key notes](#sorting-key-notes). Needs extension 0.2.0 or later |
| **Clickbox: Restart SQL Language Server** | Run after changing the executable or a remote schema |

### Other editors

Configure your LSP client to run `npx clickbox lsp` over stdio for SQL files, with the project folder as the workspace root.

- Send watched-file notifications for `**/*.sql` and `tsconfig*.json` so the server picks up saved changes.
- Set `initializationOptions.inlayHints` to `false` to turn off inlay hints.
- Set `initializationOptions.performanceHints` to `false` to turn off sorting key notes.
- Restart the server after changing a base config outside the watched paths.

The server resolves the nearest `tsconfig.json` inside the workspace, including inherited mapper entries, and reads `options.migrations` relative to that file.

### What you get

- **Completion.** Columns, tables and aliases, resolved through table aliases, joins, CTEs and aliased subqueries. Try Ctrl+Space after `SELECT e.` in `SELECT e. FROM events AS e`. Bare suggestions leave out columns that would be ambiguous across a join.
- **Typed parameters.** After a comparison with a known column, such as `workspace_id =`, type `{` and accept `workspaceId:UInt64}`.
- **Type mismatch warnings.** Declare `{workspaceId:UInt32}` against a `UInt64` column and Clickbox warns, because a narrower parameter can be intentional. A Quick Fix changes the type to match the column.
- **Mistakes in every branch.** When an `Enum` or `Bool` parameter [decides what the query does](native-sql.md#how-each-choice-is-checked), each value is checked, and the error names the value that fails.
- **Row types on hover.** Hover the outer `SELECT` to see the TypeScript row. Selected fields and aliases show inlay type hints.
- **Sorting keys.** Hover a table, or a column in its sorting key, to see the whole key. Not shown for a schema read from `CLICKBOX_URL`. A [note](#sorting-key-notes) appears under a filter that cannot use it. Both need `clickbox-cli` 0.8.0 or later.
- **Quick fixes.** Correct a misspelled column such as `workspce_id` in one edit, or use **Expand SELECT \*** to replace a standalone star with the ordered column names.
- **Go to Definition.** Jump from a table or column to its declaration in your local `CREATE TABLE` migration.
- **Insert checks.** For a [single-row insert](inserts.md#insert-one-row), the listed columns and parameter types are checked against the target table.
- **Formatting.** A `SELECT` is formatted only when it has no comments and the formatted statement parses to the same tree, so comments and inline data are never lost.

### Sorting key notes

ClickHouse skips data by comparing your filter with a table's sorting key. When a filter cannot use the key, an information note appears under its first column. Notes need `clickbox-cli` 0.8.0 or later.

```sql
SELECT name FROM events WHERE lower(name) = 'signup'
```

```text
This filter doesn't use the sorting key of events (workspace_id, name).
```

Clickbox asks embedded ClickHouse to plan the query against private copies of your tables, each with one placeholder row. It never contacts your server or runs the query on your data. The note says nothing about how much data a query reads, and a full scan of a small table is often fine.

A note appears only when no primary key, partition key, skip index or projection helps, whichever values the parameters have. Clickbox plans the query with an empty or zero value and another value for each parameter. It gives no note when some other value could change the answer, so [optional filters](native-sql.md#optional-filters) such as `{name:Nullable(String)} IS NULL OR name = {name:Nullable(String)}` never get one.

To turn notes off in VS Code, set `clickbox.performanceHints` to `false`. That setting needs extension 0.2.0 or later. Extension 0.1.0 still shows the notes, so silence individual queries there.

To silence one query, use the note's quick fix or add a comment. Formatting skips files that contain comments.

```sql
-- clickbox-ignore sorting-key: small lookup table
SELECT code FROM countries WHERE name = {name:String}
```

There are no notes for

- a schema read from `CLICKBOX_URL`
- filters on views, and queries with a union or an outer join
- queries with an `Identifier` parameter, or more than five parameters
- queries with a subquery outside `FROM` and `WITH`, or `IN` with a table or CTE, because the result depends on your data
- queries with a CTE that nothing reads
- columns selected by a CTE or subquery that contains a join, or renamed as in `WITH t(id) AS`
- queries that join a CTE or subquery
- columns without a table name or alias in front, in a query with a join
- queries that use a parameter inside `OR`, `NOT` or a condition such as `if`, or anywhere except in a comparison or search with a column, or in `LIMIT` and `OFFSET`. A conversion such as `toDate({day:String})` is fine, but not a function that can lose the value, such as `domain({url:String})`. The one exception is `name = coalesce({name:Nullable(String)}, name)`, or the same with `ifNull`.
- tables with a projection, or with a comparison or search such as `position(name, 'x')` in a key or skip index
- tables whose `CHECK` constraint rejects the placeholder row
- filters that use only a later column of the key. Whether those are slow depends on your data.

To list the notes for a whole project, for example in CI, run [`clickbox check --performance`](checks.md#find-filters-that-miss-the-sorting-key).

The planner is the embedded ClickHouse version, so another server version may use a key differently. Your server may also skip some data with column statistics, which the note ignores. The copies run in a separate process that starts with the first filtered query and uses about 180 MB of memory.

### Limits

- Completion works before a query is valid. If a later clause is unfinished, the server retries once up to a top-level clause boundary. Errors elsewhere in the statement can still prevent suggestions.
- Quoted names, recursive CTEs, correlated subqueries and unions are outside what the editor can navigate. [Native SQL analysis](native-sql.md) describes more SQL than the editor resolves, so type checking still works for those queries.
- Give computed projections explicit aliases for stable navigation. Computed columns may show only a name until the outer query is described.
- **Expand SELECT \*** is limited to a standalone, unqualified star with simple result names and no joins.
- Migration files and statements other than `SELECT` and single-row inserts receive syntax checks only.
- With `CLICKBOX_URL` set, the server sends supported queries to that database for description and reads `system.columns`. Describing a query can run a [scalar subquery](native-sql.md#what-describing-a-query-reads) in it on your real tables, as you type. There are no local migration definitions to navigate to in that mode. Avoid production credentials.

## Preview saved schema changes

Set `source` on the **top-level** `contentMappers` entry in `tsconfig.json` to type your application against the definitions in `schema/`, before a migration exists.

```json
{
  "contentMappers": [
    {
      "package": "clickbox-cli",
      "extensions": [".sql"],
      "options": { "source": "desired" }
    }
  ],
  "include": ["src/**/*.ts", "queries/**/*.sql", "commands/**/*.sql"]
}
```

Save a definition under `schema/` and both SQL assistance and TypeScript imports refresh. Run `npx tsrs --noEmit --runExternalCode` with the same configuration to find the affected callers.

| `source` | Types come from |
| --- | --- |
| `desired` | Saved definitions in `schema/` and `external/`, beside the migrations directory |
| `history` | Local migrations replayed in chDB |
| `live` | The database in `CLICKBOX_URL` |
| not set | `CLICKBOX_URL` if set, then `CLICKBOX_SCHEMA`, then local migrations |

- Keep schema files out of your application `include` patterns.
- An empty, missing or invalid desired schema is reported as an error.
- The mapper notifies the compiler about newly added definitions through a temporary watched file, so your editor must forward watched-file events.
- Preview types can differ from the deployed database. Use [`clickbox check --compare`](checks.md#preview-a-schema-change) to see exactly which contracts change, in the terminal or in CI.
