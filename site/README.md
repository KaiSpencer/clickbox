# Clickbox documentation

Run `nub install` and `nub run build:tools` at the repository root. In this directory, run `npm ci --workspaces=false`, then `npm run dev`. Open http://127.0.0.1:4174 and choose **Edit code**. Hover over SQL identifiers for types or press Ctrl+Space for completions from the Clickbox language server. Use only trusted inputs. This local server runs the mapper against the offline E2E migrations and sends its declarations to Twoslash. The client is a placeholder. No application TypeScript is executed.

Run `npm run build` to produce the standalone page at `dist/index.html`. It replays recorded mapper and Twoslash output with type hovers. Live editing requires the local server. Run `node --test inference.test.mjs` to check the examples.

## Feature baseline

[Reylo](https://reylo.dev/) introduces the toolkit with install options, an agent prompt and worked examples. Its [docs](https://reylo.dev/docs) provide search, page navigation and Markdown access. [Migrate](https://reylo.dev/migrate) has a separate introduction and the [playground](https://reylo.dev/play) analyzes editable queries.

The landing page introduces typed imports, offline validation, migrations, backfills and client APIs. Open `dist/docs/index.html` for the searchable guides.

Each docs page is one Markdown file in `docs/`, listed in `guides.mjs`. Contributor notes live in `docs/contributing/` and are not published. The build fails when a published page uses a repository-only command such as `nub run`, or links to a page or heading that does not exist. A fence such as ` ```text Usage ` sets the label on its code block, and GitHub alert blockquotes (`> [!NOTE]`, `> [!WARNING]`) render as callouts.

Try aliasing a column and fixing the TypeScript error. The Types link opens the application values table in the docs. The offline check and migration diagrams use fixed examples. The backfill walkthrough is a simulation. Follow the linked guides for prerequisites and operational details.

## Production build

Run `npm run build:hosted` from this directory after installing the workspace and site dependencies. Serve `dist/hosted` at the web root. This build uses Clickbox, chDB, the SQL language server and Twoslash locally to record the examples. The hosted editor and [playground](https://clickbox-dev.vercel.app/playground/) run the workspace analyzer and query mapper in a browser worker. On desktop the homepage and docs preload the versioned runtime files when idle unless the connection reports Data Saver or slow speeds. Phones and tablets skip this, detected by a mobile or iPadOS user agent or a coarse primary pointer, and download the runtime only when the playground opens. The playground renders a build-time snapshot while a fresh database starts in the background. Use a current browser with Memory64 and streaming WebAssembly support. SQL stays in the worker. TypeScript is checked but never executed.

The playground loads the E2E schema into Memory tables because the single-threaded build cannot run MergeTree background jobs. The sidebar previews up to 50 rows. SELECT and typed INSERT SELECT run against this database. Bulk RowBinary inserts support inference only. Migrations use the shared Clickbox schema diff for adding and renaming columns. The two-batch backfill runs real SQL with a session-only checkpoint. There is no production migration journal, durable job runner or live server connection. Reload to reset.

Run `npx playwright install chromium` then `node browser.test.mjs` after building. Set `CHROMIUM` to use an existing binary or `SITE_URL` to test a deployed site. The browser tests check inference against the compatibility fixtures and exercise inserts, migrations, query repair and backfills.

## Git deployments

[clickbox-dev](https://vercel.com/kaispencers-projects/clickbox-dev) is linked to [KaiSpencer/clickbox](https://github.com/KaiSpencer/clickbox). Branch pushes produce previews. Merging to `main` updates [production](https://clickbox-dev.vercel.app). Vercel builds from the repository root using `vercel.json` and publishes only `site/dist/hosted`.

The Linux x64 chDB binary exceeds Nub 0.11.4’s per-file limit. The site installs the native chDB and esbuild binaries with npm. Nub installs the workspace from the frozen lockfile without optional dependencies and runs the existing prepare script. The mapper and language server use the site dependencies for native module resolution during the build.

chDB 3.6.0 still imports `parseError` from the deprecated `@clickhouse/client-common`. The site overrides that dependency with the official `@clickhouse/client` package, which exports the same function. Recheck the override when upgrading chDB.
