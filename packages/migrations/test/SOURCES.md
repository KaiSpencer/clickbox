# Cloud metadata fixtures

ClickHouse Cloud is not tested live here. These fixtures stand in for the metadata a Cloud service reports. None of them was captured from a real service. Add a row for every new fixture and say where it came from.

Documentation pages:

- **SharedMergeTree**: [SharedMergeTree table engine](https://clickhouse.com/docs/cloud/reference/shared-merge-tree). It states that every MergeTree engine has a Shared analog and shows `SHOW CREATE TABLE` output with `ENGINE = SharedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')`.
- **ReplacingMergeTree**: [ReplacingMergeTree](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree), for `ReplacingMergeTree([ver [, is_deleted]])`.
- **SummingMergeTree**: [SummingMergeTree](https://clickhouse.com/docs/engines/table-engines/mergetree-family/summingmergetree).
- **CoalescingMergeTree**: [CoalescingMergeTree](https://clickhouse.com/docs/engines/table-engines/mergetree-family/coalescingmergetree).
- **CREATE VIEW**: [CREATE VIEW, SQL security](https://clickhouse.com/docs/sql-reference/statements/create/view), for `DEFINER = { user | CURRENT_USER }` and `SQL SECURITY { DEFINER | INVOKER | NONE }`, and the defaults: `DEFINER` security and `CURRENT_USER` as definer for materialized views.

The Keeper arguments in every Shared row come from the SharedMergeTree page. Where a row also shows column lists, `SETTINGS index_granularity = 8192` or the position of the `DEFINER` clause, that layout is how a self-hosted ClickHouse 26.8 server writes `create_table_query`. The documentation does not show it for Cloud.

## `src/portable.test.ts`

| Test             | Fixture                                                       | Source                                                                                                                                             |
| ---------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| normalises       | plain `SharedMergeTree`                                       | Added in #39 without a recorded origin. Matches the SharedMergeTree page. No evidence that it was captured from a service.                         |
| normalises       | `SharedReplacingMergeTree(…, ver)`                            | Added in #39 without a recorded origin. Matches the SharedMergeTree and ReplacingMergeTree pages. No evidence that it was captured from a service. |
| normalises       | `SharedReplacingMergeTree(…)` without arguments               | Added in #39 without a recorded origin. Matches the SharedMergeTree page. No evidence that it was captured from a service.                         |
| normalises       | `SharedReplacingMergeTree(…, ver, deleted)`                   | Constructed from documentation: SharedMergeTree and ReplacingMergeTree pages.                                                                      |
| normalises       | documented `SHOW CREATE TABLE` example (`myFirstReplacingMT`) | Constructed from documentation: copied from the SharedMergeTree page.                                                                              |
| normalises       | `SharedSummingMergeTree(…)`                                   | Constructed from documentation: SharedMergeTree and SummingMergeTree pages.                                                                        |
| normalises       | a backtick-quoted database                                    | Added in #39 without a recorded origin. A quoting variant of the plain row.                                                                        |
| leaves untouched | a materialized view                                           | Added in #39 without a recorded origin. Tests a literal that only looks like an engine.                                                            |
| leaves untouched | a view with an inner Shared engine                            | Added in #39 without a recorded origin. Matches the SharedMergeTree page.                                                                          |
| leaves untouched | a materialized view with a definer                            | Constructed from documentation: CREATE VIEW page.                                                                                                  |
| leaves untouched | a non-default Keeper path                                     | Added in #39 without a recorded origin. Constructed negative case.                                                                                 |
| leaves untouched | a non-default replica macro                                   | Added in #39 without a recorded origin. Constructed negative case.                                                                                 |
| leaves untouched | a user-authored Replicated engine                             | Added in #39 without a recorded origin. Constructed negative case.                                                                                 |
| leaves untouched | literals and comments                                         | Added in #39 without a recorded origin. Constructed negative case.                                                                                 |

## `test/cloud.integration.test.ts`

| Test                                 | Fixture                                                         | Source                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| matches replayed history             | `SharedMergeTree`                                               | Added in #39 without a recorded origin. Matches the SharedMergeTree page. No evidence that it was captured from a service.                         |
| matches replayed history             | `SharedReplacingMergeTree(…, ver)`                              | Added in #39 without a recorded origin. Matches the SharedMergeTree and ReplacingMergeTree pages. No evidence that it was captured from a service. |
| matches replayed history             | `SharedReplacingMergeTree(…)` without arguments                 | Constructed from documentation: SharedMergeTree page.                                                                                              |
| matches replayed history             | `SharedSummingMergeTree(…, ver)`                                | Constructed from documentation: SharedMergeTree and SummingMergeTree pages.                                                                        |
| adoption exports a portable baseline | `SharedMergeTree`                                               | Added in #39 without a recorded origin. Same row as above.                                                                                         |
| adoption exports a portable baseline | `SharedReplacingMergeTree(…, ver)`                              | Constructed from documentation: SharedMergeTree and ReplacingMergeTree pages.                                                                      |
| adoption refuses                     | `SharedCoalescingMergeTree(…)`                                  | Constructed from documentation: SharedMergeTree and CoalescingMergeTree pages.                                                                     |
| adoption refuses                     | `SharedMergeTree` with a `storage_policy`                       | Constructed from documentation: SharedMergeTree page.                                                                                              |
| adoption preserves view security     | materialized view with `DEFINER = default SQL SECURITY DEFINER` | Constructed from documentation: CREATE VIEW page, with the tables from the SharedMergeTree page.                                                   |

## `src/replicas.test.ts`

| Test            | Fixture                                                           | Source                                                                                                                                               |
| --------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud engines   | a count of 8 `Shared*MergeTree` engines in `system.table_engines` | Constructed. The SharedMergeTree page says that every MergeTree engine has a Shared analog. It does not show this table, and the count is arbitrary. |
| a Cloud version | `26.8.1.1-cloud` from `version()`                                 | Constructed. No documentation page or service was checked for this format.                                                                           |
