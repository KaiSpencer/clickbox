# SQL editing without a build step

Clickbox keeps SQL files as the source of truth. TypeScript starts the content mapper as needed and holds its virtual modules in memory. Opening an editor, running a watcher or generating declarations is never a prerequisite for running a query. The Node loader handles SQL imports independently.

## Try it

Use the workspace TypeScript version (7.1.2) and [example configuration](../e2e/tsconfig.json). Enable content mappers and external code only in a trusted workspace. The mapper can run local migrations in chDB. The example includes `queries/**/*.sql` so saved queries belong to the project even before a TypeScript import. Keep migration files outside that glob.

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

## Decision deferred: an optional SQL language server

A mapper transform gets a document without the user's cursor position. Our completion experiment generated placeholder accesses for possible cursor positions and suppressed TypeScript errors. It suggested columns at alias declarations and missed positions after AND, later ORDER BY entries and long whitespace. We removed that approach.

Revisit a dedicated language server if schema completion, table hovers, navigation to migrations, formatting or editing standalone SQL justify the extra editor setup. An LSP client could launch a workspace-local server automatically. Users might still need an extension or client configuration. Keep the server optional so installation, type checking, CI and query execution never depend on an editor process or generated files.

Before committing to that design:

1. Prototype cursor-aware completion with the ClickHouse WASM parser. A temporary identifier at the cursor can distinguish an alias from a column or table. Failed parses can provide highlights and expected tokens without a usable tree. Test recovery when other parts of the statement are incomplete.
2. Resolve names against the same migration snapshot or live database as the analyzer. Test aliases, joins, CTEs, quoted names and schema changes. Never execute edited SQL to offer suggestions.
3. Measure cold start, memory and keystroke latency with both services active. Check for duplicate chDB sessions, migration replay and diagnostics before deciding whether to share a process.
4. Try a clean editor installation. Verify that the optional client respects workspace trust, works offline and leaves the mapper usable on its own. Compare setup effort with the benefit of SQL-specific features.
