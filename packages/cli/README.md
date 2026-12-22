# clickbox-cli

Check existing ClickHouse queries with Node 24+. Set `CLICKBOX_URL` to a read-only connection, then run `npx --package=clickbox-cli clickbox check --live queries`. Install locally with `npm install -D clickbox-cli` for migration, offline analysis and language server commands. Run `npx clickbox init` for TypeScript. Use `clickbox-cli/register` for Node and `clickbox-cli/plugin` with Rolldown.

For completion, hover and diagnostics in `.sql` files, install [Clickbox SQL](https://marketplace.visualstudio.com/items?itemName=clickbox.clickbox-sql) for VS Code. It uses the CLI installed in your project.

[Clickbox documentation](https://clickbox.dev/docs/)

<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server 26.3 through 26.12. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with `npx clickbox check --live` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->
