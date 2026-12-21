# Clickbox documentation

Run `nub install --frozen-lockfile` and `nub run dev:site` at the repository root. Open http://127.0.0.1:4174 and choose **Edit code**. The Vite server uses the same in-browser database and editor as production. Client modules and CSS update during development. Restart after changing the generated pages, worker, SQL fixtures or Markdown.

The site is a private workspace. Effect UI’s Vite plugins compile the Markdown and prerender Home, Docs and Playground from `src/build/pages.ts`. BrowserRouter handles navigation. `Component.lazy` loads each page while the current one stays visible. `h.keepAlive` preserves drafts and undo history between visits. CodeMirror views detach while their page is hidden.

The tabs and query examples hydrate from the static HTML. Search loads when opened. The homepage uses a debounced Effect UI query for type checks. Playground uses separate switch-mode commands for query checks and migration previews, so an older response cannot overwrite a newer edit. The worker and the Node snapshot share an esbuild plugin so they consume the same sample project, compiler declarations and SQL fixtures. The UI dependency is an experimental snapshot pinned to a full commit and lockfile integrity hash. Keep it out of the published packages.

## Feature baseline

[Reylo](https://reylo.dev/) introduces the toolkit with install options, an agent prompt and worked examples. Its [docs](https://reylo.dev/docs) provide search, page navigation and Markdown access. [Migrate](https://reylo.dev/migrate) has a separate introduction and the [playground](https://reylo.dev/play) analyzes editable queries.

The landing page introduces typed imports, offline validation, migrations, backfills and client APIs. Open `/docs/` for the searchable guides.

Each docs page is one Markdown file in `docs/`, listed in `src/guides.ts` with its title, icon and description. It is published at its own URL, such as `/docs/migrations`. Following a link inside the docs swaps the article without a full page load. Old links such as `/docs/#migrations` redirect. When you move a section to another page, add its old address to `moved` in `src/build/content.ts`. The build also writes the search index and `sitemap.xml`. Contributor notes live in `docs/contributing/` and are not published. The build fails when a published page uses a repository-only command such as `nub run`, or links to a page or heading that does not exist. A fence such as ` ```text Usage ` sets the label on its code block, and GitHub alert blockquotes (`> [!NOTE]`, `> [!WARNING]`) render as callouts.

Try aliasing a column and fixing the TypeScript error. The offline check and migration diagrams use fixed examples. The backfill walkthrough is a simulation. Follow the linked guides for prerequisites and operational details.

## Production build

Run `nub run build:site` from the repository root. Serve `site/dist/hosted` at the web root with clean URLs so `/docs` and `/playground` resolve to their respective HTML files. This build uses Clickbox, chDB, the SQL language server and Twoslash locally to record the examples. The hosted editor and [playground](https://clickbox.dev/playground/) run the workspace analyzer and query mapper in a browser worker. On desktop the homepage and docs preload the versioned runtime files when idle unless the connection reports Data Saver or slow speeds. Phones and tablets skip this, detected by a mobile or iPadOS user agent or a coarse primary pointer, and download the runtime only when the playground opens. The playground renders a build-time snapshot while a fresh database starts in the background. Use a current browser with Memory64 and streaming WebAssembly support. SQL stays in the worker. TypeScript is checked but never executed.

The playground loads the E2E schema into Memory tables because the single-threaded build cannot run MergeTree background jobs. The sidebar previews up to 50 rows. SELECT and typed INSERT SELECT run against this database. Bulk RowBinary inserts support inference only. Schema changes are previewed with the same analyzer and planner as the CLI, and only some of them run against rows. See [schema impact previews](#schema-impact-previews). The two-batch backfill runs real SQL with a session-only checkpoint. There is no production migration journal, durable job runner or live server connection. Reload to reset.

## Schema impact previews

Chapter 02 of the playground runs the code behind `clickbox check --source desired --compare history` and `clickbox migrate generate --preview` in the browser worker. Open it with `?demo=impact`. `?demo=migrations` opens the same chapter.

Edit the saved schema SQL, which holds the full native statements, such as `MergeTree` tables with `ORDER BY`. The sandbox is the seeded in-browser database. Its tables are Memory adaptations of those definitions because the single-threaded engine cannot create MergeTree tables. Each preview builds a candidate, a scratch database with no rows, from the edited files. A preview is computed and executes nothing against rows.

- **Impact** lists each saved query, single insert and bulk insert as unchanged, changed, broken, fixed, invalid or indeterminate, with before and after parameter and row types and the TypeScript errors in its caller. Affected materialized views show their review notes.
- **Migration** shows the generated SQL or the planner's refusal and risk warnings. Each statement shows its compatibility, data impact, the CLI approval flags it would need and whether it runs in the sandbox or is preview only. A possible column rename offers the planner's candidates.
- **CLI report** shows the text the CLI would print for the same impact.

The guided example widens `spans.duration_ms` to `UInt64` and shows which queries and inserts change or break. Repair the insert binding, then the TypeScript callers. Review the migration and its rewrite warning, then apply it to the sandbox. A failed analysis shows an error state, never a stale or successful-looking result.

Contracts, schema differences, view review notes, generated SQL, risks and refusals are computed as in the CLI. Running a migration on rows is limited by the browser engine, `chdb-wasm` 0.4.0 with the single-threaded bundle, which reports ClickHouse 26.5.1.1. The CLI's native chDB 3.6.0 is ClickHouse 26.11.1.1. Apply is available only when every statement runs in the sandbox.

| Statement                                           | Sandbox         | Reason                                                                                    |
| --------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| Add a column without a default                      | Runs in sandbox | Existing rows read the type default, as in MergeTree                                      |
| Widen an integer losslessly, keeping its signedness | Runs in sandbox | Metadata only here, with values cast on read. MergeTree rewrites the column synchronously |
| Create, drop or rename a table                      | Runs in sandbox | Same as MergeTree                                                                         |
| Create or drop a view                               | Runs in sandbox | Materialized views push on insert as in MergeTree                                         |
| Add a column with a default                         | Preview only    | Existing rows read `''` or `0` instead of the default                                     |
| Change or remove a default                          | Preview only    | Only later inserts change. In MergeTree, rows without a stored value read the new default |
| Rename a column                                     | Preview only    | Existing rows read empty values under the new name                                        |
| Drop a column                                       | Preview only    | Values survive and reappear if the name is added again                                    |

The planner refuses other type changes, so they are never generated. Storage clauses cannot be replayed in the browser. A new `CREATE` is shown as written, where the CLI normalizes it through the server.

## Playground tests

From the repository root run

```sh
nub install --frozen-lockfile
nub run build:site
nub run test:site
site/node_modules/.bin/playwright install --only-shell chromium
nub run test:site:browser
```

`nub run test:site` runs Vitest and the Node tests. `engine.test.mjs` pins each row of the table above, so a `chdb-wasm` upgrade that changes engine behaviour fails. `impact.test.mjs` compares the browser results with the CLI for every scenario. `inference.test.mjs` checks inference against the compatibility fixtures. `nub run test:site:browser` runs the desktop and mobile browser scenarios against the build. Set `CHROMIUM` to use an existing binary or `SITE_URL` to test a deployed site.

## Git deployments

[clickbox-dev](https://vercel.com/kaispencers-projects/clickbox-dev) is linked to [KaiSpencer/clickbox](https://github.com/KaiSpencer/clickbox). Branch pushes produce previews. Merging to `main` updates [production](https://clickbox.dev). Vercel builds from the repository root using `vercel.json` and publishes only `site/dist/hosted`.

Linux x64 libchdb exceeds the 512 MiB file limit in Nub 0.11.4 and 0.11.5. Vercel uses pnpm 10 with the same frozen workspace lockfile. The workspace allowlist permits the pinned ClickHouse parser build and esbuild. The optional Effect peer of clickbox is also a development dependency so both installers agree on the workspace importers.

### Code examples in the guides

Use adjacent `ts Promise` and `ts Effect` fences for the same operation. Both examples appear in Markdown. The site groups them in one block and remembers the selected API across guides. Ordinary fences stay independent.

The build asks the offline SQL language server for hovers and checks TypeScript examples with Twoslash. A relative SQL import uses the preceding SQL example in the guide. The shared `./queries/events.sql` import and snippets that assume `events` use the quickstart query. A borrowed `client` is available to shorter examples. Plain text output stays literal.
