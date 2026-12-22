# Editor support

Clickbox keeps SQL files as the source of truth, so the editor experience comes in two parts.

- **In TypeScript**, the content mapper links your code to the SQL it imports. This works wherever your editor uses the TypeScript 7.1 language service with [typed SQL imports](imports.md) configured.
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

The Clickbox SQL extension starts the server for you. It is not on the Marketplace yet. Until it is, [build the `.vsix` from the repository](contributing/releasing.md#vs-code-extension) and install it with **Extensions: Install from VSIX…**.

Open your project as a trusted workspace and open a `.sql` file. The extension finds the `clickbox` executable in the workspace's `node_modules`.

| Setting or command | Purpose |
| --- | --- |
| `clickbox.executable` | Path to the CLI, absolute or relative to the workspace folder, when discovery fails |
| `clickbox.inlayHints` | Set to `false` to hide the type hints beside selected fields |
| **Clickbox: Restart SQL Language Server** | Run after changing the executable or a remote schema |

### Other editors

Configure your LSP client to run `npx clickbox lsp` over stdio for SQL files, with the project folder as the workspace root.

- Send watched-file notifications for `**/*.sql` and `tsconfig*.json` so the server picks up saved changes.
- Set `initializationOptions.inlayHints` to `false` to turn off inlay hints.
- Restart the server after changing a base config outside the watched paths.

The server resolves the nearest `tsconfig.json` inside the workspace, including inherited mapper entries, and reads `options.migrations` relative to that file.

### What you get

- **Completion.** Columns, tables and aliases, resolved through table aliases, joins, CTEs and aliased subqueries. Try Ctrl+Space after `SELECT e.` in `SELECT e. FROM events AS e`. Bare suggestions leave out columns that would be ambiguous across a join.
- **Typed parameters.** After a comparison with a known column, such as `workspace_id =`, type `{` and accept `workspaceId:UInt64}`.
- **Type mismatch warnings.** Declare `{workspaceId:UInt32}` against a `UInt64` column and Clickbox warns, because a narrower parameter can be intentional. A Quick Fix changes the type to match the column.
- **Mistakes in every branch.** When an `Enum` or `Bool` parameter [decides what the query does](native-sql.md#how-each-choice-is-checked), each value is checked, and the error names the value that fails.
- **Row types on hover.** Hover the outer `SELECT` to see the TypeScript row. Selected fields and aliases show inlay type hints.
- **Quick fixes.** Correct a misspelled column such as `workspce_id` in one edit, or use **Expand SELECT \*** to replace a standalone star with the ordered column names.
- **Go to Definition.** Jump from a table or column to its declaration in your local `CREATE TABLE` migration.
- **Insert checks.** For a [single-row insert](inserts.md#insert-one-row), the listed columns and parameter types are checked against the target table.
- **Formatting.** A `SELECT` is formatted only when it has no comments and the formatted statement parses to the same tree, so comments and inline data are never lost.

### Limits

- Completion works before a query is valid. If a later clause is unfinished, the server retries once up to a top-level clause boundary. Errors elsewhere in the statement can still prevent suggestions.
- Quoted names, recursive CTEs, correlated subqueries and unions are outside what the editor can navigate. [Native SQL analysis](native-sql.md) describes more SQL than the editor resolves, so type checking still works for those queries.
- Give computed projections explicit aliases for stable navigation. Computed columns may show only a name until the outer query is described.
- **Expand SELECT \*** is limited to a standalone, unqualified star with simple result names and no joins.
- Migration files and statements other than `SELECT` and single-row inserts receive syntax checks only.
- With `CLICKBOX_URL` set, the server sends supported queries to that database for description and reads `system.columns`. There are no local migration definitions to navigate to in that mode. Avoid production credentials.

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
