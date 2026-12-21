# clickbox

Run typed ClickHouse SQL with Promises or async iterators. Install `npm install clickbox @clickhouse/client@1.26.0` and add `clickbox-cli` for SQL imports during development. `@clickhouse/client` is a peer dependency (`^1.26.0`, tested with 1.26.0) so Clickbox uses your application's copy. Promise applications need neither Effect nor chDB. For the optional adapter, install `effect@^4.2.1` and import `ClickHouse` from `clickbox/effect`.

[Clickbox documentation](https://github.com/KaiSpencer/clickbox/blob/main/docs/getting-started.md)

<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server 26.3 through 26.12. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with `npx clickbox check --live` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->
