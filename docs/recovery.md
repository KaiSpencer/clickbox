# Recover from failures

When a migration fails, Clickbox stops and records what it knows. It never retries a statement when it can't tell whether the server ran it. This page helps you find out what happened and continue safely.

## Recover from a failed migration

Clickbox never retries a statement whose outcome is unknown. Use `npx clickbox migrate status --json` to inspect a blocked attempt.

| Situation | What happens | What to do |
| --- | --- | --- |
| The server rejects a statement for missing permissions | The attempt is recorded as failed | Grant the permission and run `migrate apply` again with the same files. Earlier acknowledged statements are skipped. |
| A migration is rejected before any statement succeeds | Nothing has run yet | Edit the migration and apply again. After the first statement succeeds, the migration can no longer be edited. |
| A DDL statement's response is lost | The attempt is uncertain and blocks further runs | Run `npx clickbox migrate resolve <attempt-id>` with the ID exactly as the error prints it. It records the statement only when the live schema proves the expected transition. |
| The connection drops during a column type rewrite | `apply` [waits for the server to finish](#long-running-statements), then continues | Nothing, unless the rewrite fails or you stop the CLI. Then use `migrate resolve` as above. |
| An `INSERT`'s response is lost | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>` after the query log flushes. A single matching `QueryFinish` on the executing replica proves the seed completed. Missing, inaccessible or conflicting records leave it blocked. |
| The server rejects a `CREATE` that passed the offline check, for example on an older version | The attempt is recorded as failed when the server returned an exception, the object is absent and the query has ended | Correct the migration or the target and run `migrate apply` again. If an earlier statement in the same migration already ran, its files can no longer change, so correct the target instead. |
| The server rejects `MODIFY SETTING` because it does not know a setting, or cannot change it | The attempt is recorded as failed, because ClickHouse checks settings before it changes the table | As above. |
| The response to `DROP VIEW` is lost, for a view that [replaces its table](migration-reference.md#views-that-replace-their-table) | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>`. It records the statement when the view is gone and the query has ended. This needs `SELECT` on `system.processes`, or on `system.query_log` after the log flushes. |
| The response to `EXCHANGE TABLES` is lost | The attempt stays blocked | See [recover from a lost table swap](#recover-from-a-lost-table-swap). Do not run the statement again before you check, because a second swap undoes the first. |
| A rejected `CREATE` left an uncertain attempt | The attempt stays blocked | Run `npx clickbox migrate resolve <attempt-id>` with the original files after the query log flushes. It records the rejection when `system.query_log` holds the exception and the object is absent. |
| Other server errors and interrupted writes | The attempt stays blocked | Inspect the target before continuing. |

A DROP refused by the table size guard is recorded as failed. Review the guard and plan again. If the journal loses the acknowledgement for a start record, the same process can mark that attempt failed after reading it back, before dispatching SQL. An interrupted process cannot make that guarantee. An empty query log never authorizes a retry.

Proving that a rejected `CREATE` left nothing behind needs `SHOW TABLES` on the target and read access to `system.processes`. `migrate resolve` also reads `system.query_log`. If an object with that name exists, including one that `IF NOT EXISTS` would have kept, the attempt stays blocked until you rename or remove it. ClickHouse Cloud and `Replicated` databases apply DDL across replicas, so one replica cannot prove absence and the attempt stays blocked there.

## Recover from a lost table swap

`EXCHANGE TABLES` that runs twice puts the original tables back, so Clickbox never sends it again after an unknown outcome. Each attempt records the UUIDs of both tables. Keep writes paused and run `npx clickbox migrate resolve <attempt-id>`. This needs `SELECT` on `system.processes`.

- **The statement is still running.** Clickbox records nothing. Try again later, and do not run the statement yourself.

- **The tables are swapped.** Clickbox records the statement. Run `migrate plan` and `migrate apply` for the rest of the migration.
- **The tables are not swapped, and `system.query_log` shows that ClickHouse refused the statement.** Clickbox records the rejection. Correct the cause and apply again.
- **The tables are not swapped, and there is no such record.** The attempt stays blocked, because the request could still arrive and would then undo a swap that you made. See below.
- **One of the names now has a third table.** The attempt stays blocked. Find out who replaced it before you continue.

In the blocked case, do not run `EXCHANGE TABLES` yourself until you have ruled out that the first request can still arrive:

1. Make sure that the CLI process has ended.
2. Restart every proxy or load balancer between the CLI and ClickHouse, or have its operator confirm that it no longer holds the request and does not send it again.
3. Restart ClickHouse, which drops a request that it has received but not yet started. **Do not restart it if either table uses the `Memory` engine**, because that deletes all rows of the table. Leave the attempt blocked, or first copy the rows of both tables somewhere durable. After the restart, restore them and compare the counts before you continue. A backfill that filled the table is not verified again.
4. Run `migrate resolve` again. If the swap has landed, it is now recorded and you are done.
5. If the tables are still not swapped, check that both tables still have the UUIDs that the message prints, run the statement once and resolve the attempt again.

If you cannot rule it out, leave the attempt blocked. In a project whose journal records table UUIDs, `schema diff` reports both tables as replaced if they are swapped again later.

If the migration stops between `EXCHANGE TABLES events AND events_new` and `RENAME TABLE events_new TO events_old`, then `events` is already the rebuilt table and `events_new` holds the original rows. Do not drop `events_new`. Run `migrate plan` and `migrate apply` again, which continue with the rename. If the rename itself has an unknown outcome, resolve it first. When it never ran, run it yourself and then resolve it.

## Undo or reorder a migration

Two more commands produce forward corrections.

- `npx clickbox migrate revert <migration-directory-name>` generates a new migration that undoes a supported change. Update `schema/` to match. Reverting a schema cannot recover deleted rows. It refuses a migration with `EXCHANGE TABLES`.
- `npx clickbox migrate rebase <migration-directory-name>` reorders an unpublished migration from your branch against a trusted target. Preview it, confirm the migration is unpublished everywhere, then repeat with the confirmation token.

## Long-running statements

Because Clickbox never retries a statement whose response was lost, commands that change the target wait for slow work instead of timing out. Commands that only read fail fast when the server stops answering.

| Statement | Time allowed without a response |
| --- | --- |
| Synchronous column modification, such as a type rewrite | 30 minutes, then the CLI [watches the server](#column-type-rewrites) |
| Other statements from `migrate apply`, a confirmed `schema restore` or `push`, and backfill batches | 1 hour |
| Commands that only inspect the target or record a decision, such as `migrate status`, `plan`, `resolve`, `schema diff` and every preview | 30 seconds |
| Live query analysis | 30 seconds, with its own server-side limits |

The CLI asks ClickHouse for a progress header every 10 seconds. Statements that move rows through a query, such as a backfill batch, send them, which keeps the socket and most load balancers active. The CLI accepts up to 1 MiB of these headers, which is several hours of progress.

Override the defaults with query parameters in `CLICKBOX_URL`, for example `?request_timeout=600000`, or `?clickhouse_setting_http_headers_progress_interval_ms=5000` behind a proxy with a shorter idle timeout. The client logs a warning for each overridden value. These parameters apply to every connection made from that URL, including live query analysis, and one `request_timeout` replaces both migration limits.

If the connection still drops, the attempt has an unknown outcome and blocks further runs. Check `system.query_log` for the attempt's query ID before continuing.

### Column type rewrites

A type rewrite, such as widening an integer, runs synchronously and sends nothing until it finishes. A large table can take longer than the 30 minutes above, or longer than the idle timeout of a proxy or load balancer in front of ClickHouse.

ClickHouse keeps rewriting after the client has gone, so `apply` does not give up when that connection is lost. It prints a notice and checks the server every few seconds.

```text
Connection lost during the rewrite of events.n. Waiting for the server to finish it.
```

When every stored part holds the new type and the table has no unfinished mutation, `apply` records the statement and continues with the rest of the migration. You can leave it running.

The attempt is left with an unknown outcome, as for any other statement, if the rewrite fails, if the statement never reached the server, or if the CLI can no longer reach it. The same applies when you stop the CLI while it waits. The rewrite carries on without it. Once it has finished, run `migrate resolve` with the attempt ID. It records a rewrite on the same evidence: the new type in every stored part, and no outstanding or failed mutations on the table.
