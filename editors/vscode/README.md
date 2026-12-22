# Clickbox SQL

Open a trusted Clickbox workspace to get ClickHouse SQL completion, hover, diagnostics, formatting and navigation to local table declarations. The extension starts the workspace CLI over stdio. It does not bundle a database or install the CLI.

Use Node 24+ and install workspace dependencies first. The project needs a tsconfig.json with a direct or inherited clickbox-cli content mapper entry. Local analysis replays supported migrations in embedded chDB. Setting CLICKBOX_URL in the editor environment sends query analysis to that server instead. Only open trusted projects.

Hover the outer SELECT to see the TypeScript row. Type `{` after a column equality for a typed parameter. Use Quick Fix on mismatched parameter types or misspelled columns, or expand a standalone SELECT star. Set `clickbox.inlayHints` to false to hide projected field types. A note appears under a filter that cannot use its table's sorting key. Set `clickbox.performanceHints` to false to hide those notes.

Set `clickbox.executable` to the CLI path if discovery fails. Use **Clickbox: Restart SQL Language Server** after changing the executable or remote schema.

## Build from source

The extension is not on the Marketplace yet. To build the `.vsix`, clone [the repository](https://github.com/KaiSpencer/clickbox) and use Node 24+ with [Nub](https://nubjs.com/) 0.11.4.

```sh
nub install --frozen-lockfile
cd editors/vscode
npm exec --yes --package=@vscode/vsce@4.1.1 -- vsce package --no-dependencies --allow-missing-repository --skip-license
```

Install the resulting file with **Extensions: Install from VSIX…**, then open your own project. The extension uses the `clickbox-cli` installed in that project.
