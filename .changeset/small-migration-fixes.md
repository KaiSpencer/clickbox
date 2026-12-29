---
"clickbox-cli": patch
---

Fix five problems in migrations and schema commands:

- An `INSERT` in a migration no longer leaves rows out of a view's table without an error if the account has `materialized_views_ignore_errors = 1`. A view that fails is now an error, and `migrate apply` stops before it sends anything if the account may not change that setting.
- `SummingMergeTree((n))` and `SummingMergeTree(n)` no longer count as different.
- `schema accept` no longer leaves a migration file behind if it cannot prepare the migration history. If something fails after it wrote the file, the message says what to do with it.
- With replicated tables, the approval of the first `migrate apply` now works on every server, not only on the one that made the plan.
- With replicated tables, the previews of `schema push` and `schema restore` no longer show an approval, or "No changes", if Clickbox could not check that every replica has the current definitions and that the new tables fit. `--json` then has `blocked: true`.
