# Clickbox SQL

ClickHouse SQL editing for projects that use [Clickbox](https://clickbox.dev/).

![Editing a query in VS Code. Completion adds the title column, hovering over SELECT shows the TypeScript row, a quick fix corrects a misspelled column, and Go to Definition opens the migration that created the table.](https://raw.githubusercontent.com/KaiSpencer/clickbox/main/docs/assets/vscode-dark.gif)

- **Completion** for tables, columns, aliases and typed parameters
- **Hover** for column types, and the TypeScript row on the outer `SELECT`
- **Diagnostics and quick fixes** for misspelled columns and mismatched parameter types
- **Sorting key notes** under filters that can't use a table's sorting key
- **Go to Definition** from a table or column to its local migration
- **Type hints** beside selected fields
- **Formatting** for `SELECT` statements

## Get started

You need Node 24 or later. The extension uses the Clickbox CLI installed in your project and does not include it.

1. Install the CLI with `npm install -D clickbox-cli`.
2. Run `npx clickbox init`. It adds the `clickbox-cli` entry to your `tsconfig.json`. If your config uses `extends`, `references`, `files` or `exclude`, [add the entry yourself](https://clickbox.dev/docs/imports#configure-typescript).
3. Open the project in VS Code, trust the workspace and open a `.sql` file.

If you installed the CLI while VS Code was open, run **Clickbox: Restart SQL Language Server** from the Command Palette.

Follow the [getting started guide](https://clickbox.dev/docs/getting-started) to set up migrations and queries.

## SQL imports in TypeScript files

This extension covers `.sql` files. If VS Code reports `Cannot find module` when a TypeScript file imports one, install Microsoft's [TypeScript 7 extension](https://marketplace.visualstudio.com/items?itemName=TypeScriptTeam.native-preview). You need it until VS Code includes TypeScript 7.1 or later.

## If nothing happens in a SQL file

Run **Clickbox: Restart SQL Language Server**. It warns you if no open folder has the CLI. Then check these:

- **The CLI is installed in the folder you opened.** In a monorepo, the CLI may be in a package or in a parent folder instead. Set `clickbox.executable` to its path, relative to the folder you opened. For example, use `packages/app/node_modules/.bin/clickbox` or `../../node_modules/.bin/clickbox`.
- **The nearest `tsconfig.json` has a `clickbox-cli` content mapper**, directly or through `extends`. See [Configure TypeScript](https://clickbox.dev/docs/imports#configure-typescript).
- **The workspace is trusted.** The extension stays off in Restricted Mode.
- **The folder path has no square brackets.** Folders with names such as `[app]` are not supported yet.

## Settings

| Setting                     | Purpose                                                      |
| --------------------------- | ------------------------------------------------------------ |
| `clickbox.executable`       | Path to the CLI, absolute or relative to the opened folder   |
| `clickbox.inlayHints`       | Set to `false` to hide the type hints beside selected fields |
| `clickbox.performanceHints` | Set to `false` to hide sorting key notes                     |

## Sorting key notes

ClickHouse skips data by comparing a filter with the table's sorting key. When a filter such as `WHERE lower(name) = 'signup'` can't use the key, a note appears under it. Hover a table to see its key.

Notes come from your local schema, so there are none when `CLICKBOX_URL` supplies it. To silence one query, use the quick fix or add `-- clickbox-ignore sorting-key`. Notes and sorting key hover need `clickbox-cli` 0.8.0 or later. [Read when notes appear](https://clickbox.dev/docs/editor#sorting-key-notes).

## Platforms

Analysis runs locally in embedded ClickHouse (chDB) on macOS and glibc-based Linux. chDB has no build for Windows or Alpine. The extension is untested on those platforms. To use a ClickHouse server for analysis instead, set `CLICKBOX_URL` in the editor's environment and leave `source` unset in the content mapper's `options`, or set it to `live`. With `source` set to `history` or `desired`, analysis always needs chDB.

## Trust and data

Only open projects you trust. The extension runs the CLI from your workspace, which replays your local migrations in chDB. When it analyzes against `CLICKBOX_URL`, it sends supported queries to that server for description. Avoid production credentials.

See [editor support](https://clickbox.dev/docs/editor) for everything the editor can do and its limits. Report problems on [GitHub](https://github.com/KaiSpencer/clickbox/issues).
