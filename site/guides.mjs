import { readFileSync } from "node:fs";

// Compose routes from the same Markdown that GitHub readers see.
function guide(name) {
  const text = readFileSync("../docs/" + name + ".md", "utf8");
  function at(heading) {
    const index = text.indexOf("\n## " + heading + "\n");
    if (index < 0) throw Error("Missing heading in " + name + ": " + heading);
    return index;
  }
  return (start, end) =>
    text.slice(start ? at(start) : 0, end ? at(end) : undefined).trim();
}
const setup = guide("getting-started");
const editor = guide("editor");
const types = guide("types");
const testing = guide("testing");
const migrations = guide("migrations");
const backfills = guide("backfills");

export const pages = [
  ["overview", "Overview", "box", "Start here"],
  [
    "getting-started",
    "Quickstart",
    "zap",
    null,
    "getting-started",
    setup(null, "Import SQL from TypeScript") +
      "\n\nNext, [import the query in TypeScript](imports.md) or [check it offline](checks.md).",
  ],
  [
    "imports",
    "Typed SQL imports",
    "file-code",
    "Features",
    "getting-started",
    `# Typed SQL imports

Start with the [events query from the quickstart](getting-started.md). Clickbox reads the parameter and result types directly from SQL.

${setup("Import SQL from TypeScript", "Promise client")}

## Import the query

\`\`\`ts
import events from "./queries/events.sql";

const rows = await events.run(client, { workspaceId: 42n });
\`\`\`

With an existing ClickHouse client, TypeScript checks the parameter against \`UInt64\` and infers each row from the selected columns. See [ClickHouse types](types.md) for the full mapping.

Continue with [Promise and Effect clients](clients.md) to run the query.

${setup("Deploy without the mapper", "Work offline")}`,
  ],
  [
    "clients",
    "Promise & Effect",
    "plug",
    null,
    "getting-started",
    `# Promise and Effect clients

Both clients use the same [typed SQL import](imports.md). The examples use the events table and connection from the [quickstart](getting-started.md).

${setup("Promise client", "Deploy without the mapper")}`,
  ],
  [
    "inserts",
    "Bulk inserts",
    "table-2",
    null,
    "types",
    `# Bulk inserts

Import an INSERT statement to infer the input row from its column list. See [ClickHouse types](types.md) for the values each column accepts.

${types("Bulk inserts").replace("## Bulk inserts", "## Define the batch")}`,
  ],
  [
    "checks",
    "Query checks",
    "list-checks",
    null,
    "getting-started",
    `# Query checks

Check your SQL before deployment with the [Clickbox CLI](cli.md). Install it with \`npm install -D clickbox-cli\` in a trusted project.

## Check against a live database

Set \`CLICKBOX_URL\` to a development database with read-only access. Clickbox reads metadata without executing your application queries.

\`\`\`sh
npx clickbox check --live queries
\`\`\`

${setup("Work offline")}

## Run in CI

\`\`\`sh
npx clickbox check --offline --json queries
\`\`\`

This replays your migrations in chDB and checks the queries against the resulting schema. Keep the TypeScript check too. It catches callers that still use an old property name. See [exit codes and JSON output](cli.md#exit-codes-and-json-output).`,
  ],
  [
    "migrations",
    "Migrations",
    "layers",
    null,
    "migrations",
    migrations(null, "Optional project configuration").replace(
      /^\[Project spec\].*$/m,
      "Start with a new table or [adopt an existing database](migrations.md#adopt-an-existing-database). See [configuration](configuration.md) to customize paths and the migration journal.",
    ),
  ],
  [
    "backfills",
    "Backfills",
    "history",
    null,
    "backfills",
    backfills(null, "Roadmap").replace(
      /^\[Project spec\].*$/m,
      "Populate a materialized view with historical rows in resumable batches. A later [migration](migrations.md) can require a verified backfill.",
    ),
  ],
  [
    "editor",
    "Editor support",
    "code",
    null,
    "editor",
    editor(null, "What the mapper owns") +
      "\n\n" +
      editor("Optional SQL language server").replaceAll("### ", "## "),
  ],
  [
    "types",
    "ClickHouse types",
    "braces",
    "Reference",
    "types",
    types(null, "Bulk inserts").replace("](editor.md)", "](imports.md)") +
      "\n\nSee [bulk inserts](inserts.md) for batch input rules.",
  ],
  [
    "cli",
    "CLI & diagnostics",
    "terminal",
    null,
    "testing",
    `# CLI and diagnostics

Install \`clickbox-cli\` locally and run its executable with \`npx clickbox\`.

## Commands

| Command | Purpose |
| --- | --- |
| [\`npx clickbox init\`](imports.md) | Configure typed SQL imports |
| [\`npx clickbox check\`](checks.md) | Validate SQL files |
| [\`npx clickbox migrate\`](migrations.md) | Generate, check, plan and apply migrations |
| [\`npx clickbox schema\`](migrations.md#ownership-drift-and-recovery) | Inspect drift and manage external definitions |
| [\`npx clickbox backfill\`](backfills.md) | Plan, run and resume backfills |
| [\`npx clickbox lsp\`](editor.md#other-editors) | Start the SQL language server |

${testing("Standalone SQL validation").replace("Exit code **0**", "## Exit codes and JSON output\n\nExit code **0**")}`,
  ],
  [
    "configuration",
    "Configuration",
    "settings",
    null,
    "migrations",
    `# Configuration

## Connection and analysis mode

The mapper and SQL language server use \`CLICKBOX_URL\` when set. The [query checker](checks.md) defaults to offline replay even when the variable is set. Pass \`--live\` to check against that connection.

${migrations("Optional project configuration", "Target design")}

## TypeScript configuration

See [typed SQL imports](imports.md#import-sql-from-typescript) for the mapper entry in tsconfig.json. The mapper resolves \`options.migrations\` relative to that configuration file.

${editor("What the mapper owns", "Optional SQL language server")}`,
  ],
  [
    "testing",
    "Repository tests",
    "flask-conical",
    null,
    "testing",
    testing(null, "Standalone SQL validation"),
  ],
];

// Preserve links to the original design notes without putting future features in the guides.
export const notes = [
  [
    "migration-design",
    "Migration design",
    null,
    null,
    "migrations",
    "# Migration design\n\n" +
      migrations("Target design").replace(
        "backfills.md#deployment-dependencies",
        "backfill-design.md#deployment-dependencies",
      ),
  ],
  [
    "backfill-design",
    "Backfill roadmap",
    null,
    null,
    "backfills",
    "# Backfill roadmap\n\n" + backfills("Roadmap"),
  ],
];
