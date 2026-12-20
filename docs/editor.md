# SQL editing without a build step

Clickbox keeps SQL files as the source of truth. TypeScript starts the content mapper as needed and holds its virtual modules in memory. Opening an editor, running a watcher or generating declarations is never a prerequisite for running a query. The Node loader handles SQL imports independently.

## Try it

Use the workspace compiler (tsrs 7.1.0) and [example configuration](../e2e/tsconfig.json). Enable content mappers and external code only in a trusted workspace. The mapper can run local migrations in chDB. The example includes `queries/**/*.sql` so saved queries belong to the project even before a TypeScript import. Keep migration files outside that glob.

Given this query in `events.sql`:

```sql
SELECT name AS label, id
FROM events
WHERE workspace_id = {workspaceId:UInt64}
```

and a TypeScript caller with a configured client:

```ts
import events from "./events.sql";

const rows = await events.run(client, { workspaceId: 42n });
const label = rows[0]?.label;
```

- Go to Definition on `label` after `?.` opens the SQL alias. On the argument key `workspaceId` it opens the parameter name.
- Hover over `id` in the select list to see the TypeScript property type and ClickHouse type. Find References on the SQL alias lists TypeScript reads.
- Changing the alias invalidates callers that still read the old name. SQL analysis errors remain Clickbox diagnostics.

The [integration test](../tests/integration/language-server.integration.test.ts) sends requests directly to the TypeScript language service. Run `nub run test:integration` to verify the protocol. Editor clients must forward SQL requests to that service for SQL-side actions. We have not verified automatic routing in VS Code or other editors.

## What the mapper owns

The [mapper](../packages/mapper/src/editor.ts) maps existing Row and Params property declarations to byte ranges from the ClickHouse lexer after successful analysis. It needs no additional catalog query. It links explicit bare output names and aliases and the first occurrence of a named parameter. A wildcard has no individual SQL field declarations. Quoted names and arbitrary expression references are outside this scope. Cross-language rename is disabled because changing an alias, parameter or physical column has different consequences.

## Optional SQL language server

Use the extension when you want SQL suggestions before a query is valid. TypeScript's mapper receives a document without a cursor position. The SQL server gets the position directly. It replaces the current word with a temporary identifier, parses that copy locally with ClickHouse WASM and uses the identifier's role in the syntax tree to decide what to suggest. A column reference, a table reference and an alias declaration need different answers. The temporary statement never reaches the database.

### VS Code

1. Use Node 24+ and run `nub install --frozen-lockfile` at the repository root.
2. Install the local VSIX using **Extensions: Install from VSIX...**. To build the extension package from source, run the following from the repository root. Only extension developers need this packaging step.

   ```sh
   cd editors/vscode
   npm exec --yes --package=@vscode/vsce@4.1.1 -- vsce package --no-dependencies --allow-missing-repository --skip-license
   ```

3. Open the repository root as a trusted workspace. Open [get_events.sql](../e2e/queries/get_events.sql) in SQL mode. Hover over `events`, use Go to Definition on `name`, or try Ctrl+Space after `SELECT e.` in `SELECT e. FROM events AS e`.

The extension locates the workspace CLI or the source checkout and starts it automatically. Set `clickbox.executable` to an absolute executable path or a path relative to the workspace folder to override discovery. Run **Clickbox: Restart SQL Language Server** after changing a remote schema. No published CLI or Marketplace extension is required to try this checkout.

### Try the editing features

- Delete the parameter after `workspace_id =` and type `{`. Accept `workspaceId:UInt64}`. A closing brace added by the editor is consumed. This works on direct equality comparisons with a known column.
- Change the type to `UInt32`. Clickbox warns about the mismatch because a narrower parameter can be intentional. Use Quick Fix on the type to match the column.
- Hover the outer `SELECT` in [event_summary.sql](../e2e/queries/event_summary.sql) for its TypeScript row. Named fields and aliases show type hints. Disable them with `"clickbox.inlayHints": false`. Other clients can set `initializationOptions.inlayHints` to false. The hints and hover reuse the latest successful description for this document version.
- On the star in `SELECT * FROM events`, use `Expand SELECT *` to insert the ordered column names. This is limited to a standalone unqualified star with simple result names and no joins. Try Quick Fix on `workspce_id` for a one-edit correction.
- Complete `b.` in `SELECT b. FROM events e JOIN boundaries b ON e.id = b.id`. Bare suggestions omit ambiguous columns. CTEs and aliased subqueries expose their projected names. Direct projections carry schema details through each scope. Computed columns may only have a name until the outer query is described.

### Other editors

Configure a SQL client to run `node /absolute/path/to/packages/cli/dist/index.js lsp` over stdio. Use the project folder as the workspace root. Send watched-file notifications for SQL files and tsconfig.json to pick up saved changes. The server resolves the nearest tsconfig.json inside the workspace, including inherited mapper entries. The resolved `contentMappers` must include `clickbox-cli`. Both services resolve `options.migrations` relative to the project configuration. Watch `tsconfig*.json` files too. Restart after changing a base configuration outside the watched paths.

### Scope and tradeoffs

- The server and mapper share project discovery for migrations, replay, type analysis and the restricted query grammar. They run in separate processes and may each open an embedded session. No extra service or generated file is required to run or type-check an application.
- Each active analysis engine caches the current database's columns and sorting key membership. History mode refreshes the local snapshot when a migration is saved. [Desired mode](#preview-saved-schema-changes) uses saved schema definitions instead. Go to Definition targets bare table and column declarations in supported local CREATE TABLE migrations.
- **Use trusted workspaces only.** Local analysis replays supported migrations and seeds in temporary chDB. In live mode, the server sends supported queries for description to that database and reads system.columns. Remote analysis has no local migration definitions. Avoid production credentials.
- The editor resolves bare and qualified columns through table aliases, joins, subquery CTEs and aliased derived tables. For a direct projection such as `SELECT name AS id FROM events e ORDER BY id`, the unqualified reference links to the alias while `e.id` links to the physical column. The resolver models ClickHouse’s default alias preference. If a later clause is unfinished, completion retries once up to a top-level clause boundary. Errors elsewhere can still prevent suggestions. Quoted names, recursive CTEs, correlated subqueries and unions are outside the supported scope. Give computed projections explicit aliases for stable navigation. [Native query analysis](native-sql.md) can describe more SQL than the editor can navigate. For [parameterized INSERTs](../e2e/commands/insert-event.sql), the mapper and language server check the explicit columns and types against the target table. Try changing `{id:UInt64}` to `{id:String}`. Other statements and migration files receive syntax checks.
- Formatting only edits a SELECT when it has no comments and the formatted statement parses to the same tree. This avoids losing comments and inline insert data.

The server indexes local declarations once per schema snapshot. Cached lookups and formatting can proceed while remote diagnostics wait for a response. Engine changes and database operations share a single permit because chDB supports one session per process. A cold lookup can still wait for database work, and synchronous native calls still occupy the event loop. Measure memory, duplicate analysis and typing latency on large projects before considering a shared process. Check how editors combine the TypeScript and SQL providers before adding overlapping diagnostics or rename support.

## Preview saved schema changes

Set `source` in the **top-level** `contentMappers` entry of your tsconfig to check application imports before writing a migration.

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

Keep schema files out of the application include patterns. Save a definition in `schema/` to refresh SQL assistance and TypeScript imports. Both `schema/` and `external/` live alongside the configured migrations directory. The mapper uses a temporary watched file to notify tsrs about newly added definitions. Editors must forward watched-file events, including changes to that file. An empty, missing or invalid desired schema produces an error.

Use `history` to replay local migrations or `live` to describe queries on the database in `CLICKBOX_URL`. Explicit selection bypasses automatic URL and single-file snapshot selection. Omit the option to retain existing defaults. Run `tsrs --noEmit --runExternalCode` in a trusted project with the same configuration to find affected TypeScript callers. Preview types can differ from the deployed database.

See [comparing application contracts](migrations.md#compare-application-contracts) for CI.
