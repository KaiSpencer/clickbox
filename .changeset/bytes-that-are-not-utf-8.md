---
"clickbox-cli": patch
---

Fix wrong migrations for definitions with bytes that are not UTF-8, such as `DEFAULT '\xFF'`. Versions 0.1.0 to 0.8.0 read such a byte as the character `�`. `migrate generate` then wrote `DEFAULT '�'`, and applying that stored other values than you asked for. It also reported no changes between `'\xFF'` and `'\xFE'`. In 0.1.0 and 0.2.0 only comments were affected. Later versions also got defaults, `ENUM` names, TTLs, indexes, projections and view queries wrong.

`migrate generate`, `migrate adopt`, `schema diff`, `accept`, `restore`, `push` and `pull` now keep these bytes and write them as `\xFF`.

If you use such bytes, search `migrations/`, `schema/` and `external/` for `�` after you upgrade:

- If only a migration contains it, run `clickbox migrate generate`. It writes a migration that corrects the definition. Rows that already stored the wrong value keep it, so correct them yourself.
- If a file in `schema/` contains it, write the right bytes there first. `schema pull` and `migrate adopt` could write the wrong character too.
- If `schema diff` now reports a difference that it missed before, review it and use `schema accept` or `schema restore`.
- Finish running backfills on such tables before you upgrade. The new version sees other definitions and refuses to resume them.
