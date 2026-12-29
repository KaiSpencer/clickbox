# Clickbox documentation

Run `nub install --frozen-lockfile` and `nub run dev:site` at the repository root. Open http://127.0.0.1:4174 and choose **Edit code**. The Vite server uses the same in-browser database and editor as production. Client modules and CSS update during development. Restart after changing the generated pages, worker, SQL fixtures or Markdown.

The site is a private workspace. Effect UI’s Vite plugins compile the Markdown and prerender Home, Docs and Playground from `src/build/pages.ts`. BrowserRouter handles navigation. `Component.lazy` loads each page while the current one stays visible. `h.keepAlive` preserves drafts and undo history between visits. CodeMirror views detach while their page is hidden.

The tabs and query examples hydrate from the static HTML. Search loads when opened. The homepage uses a debounced Effect UI query for type checks. Playground uses separate switch-mode commands for query checks and migration previews, so an older response cannot overwrite a newer edit. The worker and the Node snapshot share an esbuild plugin so they consume the same sample project, compiler declarations and SQL fixtures. The UI dependency is an experimental snapshot pinned to a full commit and lockfile integrity hash. Keep it out of the published packages.

## README clips

`nub run record:demos` records the GIFs in `docs/assets` from the scenes in `recordings/scenes`, in light and dark. Each scene runs the built CLI and the TypeScript compiler in a temporary project, and draws their output on `recordings/stage.html`. Typing speed and pauses are scripted. A scene fails if a command does not do what the clip shows. Run it again after changing CLI output that appears in a clip. It needs the `script` command, which macOS includes and most Linux distributions provide in `util-linux`. The backfill scene also needs Docker. It starts its own ClickHouse on port 18130 and removes it afterwards. Set `CLICKBOX_RECORDINGS_PORT` to use another port. To record one scene after building the tools, run `node recordings/record.ts rename` in `site`.

The `vscode` scene drives the VS Code installed on your machine, with a temporary profile and the extension from `editors/vscode`. A window opens for a few seconds per theme. Leave it focused. Set `CLICKBOX_VSCODE` if the executable is not at the default macOS path. After changing the extension, run `nub run build` in `editors/vscode` before recording this scene alone.

## Preview deployments

Vercel deploys `main` automatically and ignores pushes to other branches. To preview a change, run `nub run preview:site` at the repository root. It builds the current checkout, including uncommitted changes, uploads the result and prints the URL. Run it again after further changes, and paste the URL into the pull request if reviewers need it.

You need access to the `clickbox-dev` Vercel project. Log in once with `npx vercel login`. Viewers also need a Vercel login with access, because previews are protected.

## Feature baseline

[Reylo](https://reylo.dev/) introduces the toolkit with install options, an agent prompt and worked examples. Its [docs](https://reylo.dev/docs) provide search, page navigation and Markdown access. [Migrate](https://reylo.dev/migrate) has a separate introduction and the [playground](https://reylo.dev/play) analyzes editable queries.

The landing page introduces typed imports, offline validation, migrations, backfills and client APIs. Open `/docs/` for the searchable guides.

Each docs page is one Markdown file in `docs/`, listed in `src/guides.ts` with its title, icon and description. It is published at its own URL, such as `/docs/migrations`. Following a link inside the docs swaps the article without a full page load. Old links such as `/docs/#migrations` redirect. When you move a section to another page, add its old address to `moved` in `src/build/content.ts`. The build also writes the search index and `sitemap.xml`. Contributor notes live in `docs/contributing/` and are not published. The build fails when a published page uses a repository-only command such as `nub run`, or links to a page or heading that does not exist. A fence such as ` ```text Usage ` sets the label on its code block, a ` ```sql Run ` fence adds a button that runs the query on the playground's sample tables, and GitHub alert blockquotes (`> [!NOTE]`, `> [!WARNING]`) render as callouts.

Try aliasing a column and fixing the TypeScript error. The offline check and migration diagrams use fixed examples. The backfill walkthrough is a simulation. Follow the linked guides for prerequisites and operational details.

## Production build

Run `nub run build:site` from the repository root. Serve `site/dist/hosted` at the web root with clean URLs so `/docs` and `/playground` resolve to their respective HTML files. This build uses Clickbox, chDB, the SQL language server and Twoslash locally to record the examples. The hosted editor and [playground](https://clickbox.dev/playground/) run the workspace analyzer and query mapper in a browser worker. On desktop the homepage and docs preload the versioned runtime files when idle unless the connection reports Data Saver or slow speeds. Phones and tablets skip this, detected by a mobile or iPadOS user agent or a coarse primary pointer, and download the runtime only when the playground opens. The playground renders a build-time snapshot while a fresh database starts in the background. Use a current browser with Memory64 and streaming WebAssembly support. SQL stays in the worker. TypeScript is checked but never executed.

The playground loads the E2E schema into Memory tables because the single-threaded build cannot run MergeTree background jobs. Source rows shows up to 50 rows. SELECT and typed INSERT SELECT run against this database. Bulk RowBinary inserts support inference only. Migrations are generated with the same analyzer and planner as the CLI, and are never applied to these rows. See [migrations](#migrations). The backfill chapter shows the output of `backfill create`, `run` and `resume` for a view that counts events per workspace. The browser copies and verifies real rows into the destination table, but does not create the view. There is no production migration journal, durable job runner or live server connection. Reload to reset.

## Migrations

Chapter 02 of the playground edits one schema file and runs the code behind `clickbox migrate generate` in the browser worker. Open it with `?demo=migrations`. Older `?demo=impact` links open the same chapter.

The terminal shows the command and what the CLI prints for it. `src/playground/cli.js` builds that text from the worker's plan. When a column may have been renamed, the terminal asks the CLI's question and takes a typed answer. When the CLI asks for a flag, such as `--allow-rewrite`, the terminal offers it as a button that runs the command again. Once a migration is generated, the terminal runs `clickbox check` to show the saved SQL it breaks. The generated file appears underneath.

Each run builds a candidate, a scratch database with no rows, from the edited file. Tables are Memory adaptations of the schema because the single-threaded engine cannot create MergeTree tables. The browser engine, `chdb-wasm` 0.4.0, reports ClickHouse 26.5.1.1. The CLI's native chDB 3.6.0 is ClickHouse 26.11.1.1. Storage clauses cannot be replayed in the browser, so a new `CREATE` is shown as written, where the CLI normalizes it through the server.

## Playground tests

From the repository root run

```sh
nub install --frozen-lockfile
nub run build:site
nub run test:site
site/node_modules/.bin/playwright install --only-shell chromium
nub run test:site:browser
```

`nub run test:site` runs Vitest and the Node tests. `engine.test.mjs` pins the `chdb-wasm` limits the previews work around, so an upgrade that changes them fails. `impact.test.mjs` compares the browser results and the terminal text with the CLI for every scenario. `inference.test.mjs` checks inference against the compatibility fixtures. `nub run test:site:browser` runs the desktop and mobile browser scenarios against the build. Set `CHROMIUM` to use an existing binary or `SITE_URL` to test a deployed site.

## Git deployments

[clickbox-dev](https://vercel.com/kaispencers-projects/clickbox-dev) is linked to [KaiSpencer/clickbox](https://github.com/KaiSpencer/clickbox). Branch pushes produce previews. Merging to `main` updates [production](https://clickbox.dev). Vercel builds from the repository root using `vercel.json` and publishes only `site/dist/hosted`.

Linux x64 libchdb exceeds the 512 MiB file limit in Nub 0.11.4 and 0.11.5. Vercel uses pnpm 10 with the same frozen workspace lockfile. The workspace allowlist permits the pinned ClickHouse parser build and esbuild. The optional Effect peer of clickbox is also a development dependency so both installers agree on the workspace importers.

### Code examples in the guides

Use adjacent `ts Promise` and `ts Effect` fences for the same operation. Both examples appear in Markdown. The site groups them in one block and remembers the selected API across guides. Ordinary fences stay independent.

The build asks the offline SQL language server for hovers and checks TypeScript examples with Twoslash. A relative SQL import uses the preceding SQL example in the guide. The shared `./queries/events.sql` import and snippets that assume `events` use the quickstart query. A borrowed `client` is available to shorter examples. Plain text output stays literal.
