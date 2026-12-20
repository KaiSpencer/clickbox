# clickbox

Run typed ClickHouse SQL with Promises or async iterators. Install `npm install clickbox @clickhouse/client@1.26.0` and add `clickbox-cli` for SQL imports during development. `@clickhouse/client` is a peer dependency (`^1.26.0`, tested with 1.26.0) so Clickbox uses your application's copy. Promise applications need neither Effect nor chDB. For the optional adapter, install `effect@^4.2.1` and import `ClickHouse` from `clickbox/effect`.

[Clickbox documentation](https://github.com/KaiSpencer/clickbox/blob/main/docs/getting-started.md)
