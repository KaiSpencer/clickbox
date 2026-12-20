---
"clickbox-cli": minor
---

**Action required:** removing a materialized view's definition no longer generates `DROP VIEW` with `--allow-destructive` alone. Name the view with `--drop-view <name>`, as `--drop-table` already works for tables. This also applies to `migrate revert` and the `schema` commands.

`migrate apply` now waits for a column type rewrite that the server continues after the connection is lost, for example behind a proxy with an idle timeout or after 30 minutes without a response. It records the statement once every stored part holds the new type. `migrate resolve` proves a finished rewrite the same way and no longer needs a query log entry, and `schema accept` can record an integer widening that was made directly on the server.

Migrations are checked more strictly before they change a table. `plan` and `apply` stop when an ordinary view, or a `Buffer`, `Merge` or `Distributed` table, reads a table that a pending statement renames, drops or alters. A confirmed `apply` checks before each statement that its table is still the one that was approved. Renames and column changes in a database without table UUIDs are refused before the first statement instead of part way through. Column `TTL` clauses are rejected like table `TTL`.

`check --compare` no longer exits 2 without an explanation. A view that cannot be assessed is reported as a `CB3002` error, and only when the change reaches it. Tables with replicated engines are compared with `history` on their whole definition, not only their columns.

Other fixes:

- Tables and databases named `engine` are handled when adopting from ClickHouse Cloud and when generating changes.
- A mistyped `CLICKBOX_URL` parameter is named in the error instead of being reported as a failed request.
- Read-only commands such as `migrate status`, `plan` and `schema diff` time out after 30 seconds instead of an hour when the server stops answering.
- The TypeScript mapper stays running when a schema directory cannot be watched, and reports an invalid `source` option on the option itself.
- A migrations directory named `schema` is rejected when saved definitions are used, instead of being read as the definitions.
