---
"clickbox-cli": patch
---

Fix wrong migrations for definitions with bytes that are not UTF-8, such as `DEFAULT '\xFF'`. Versions 0.1.0 to 0.8.0 read such a byte as the character `�`. `migrate generate` then wrote `DEFAULT '�'`, and applying that stored other values than you asked for. It also reported no changes between `'\xFF'` and `'\xFE'`. In 0.1.0 and 0.2.0 this affected comments and the queries of views. Later versions also got defaults, `ENUM` names, TTLs, indexes, projections and table settings wrong.

Every command that reads a definition now keeps these bytes and writes them as `\xFF`. Other definitions are read as before, including ones with a real `�`.

If you use such bytes, finish running backfills on those tables before you upgrade, because the new version can refuse to resume them. After the upgrade, search `migrations/`, `schema/` and `external/` for `�`. If you find any that you did not write yourself, follow these steps in order:

1. In `schema/`, write the right bytes, such as `'\xFF'`. `schema pull` and `migrate adopt` could write the wrong character there too.
2. For a table in `external/`, run `clickbox schema pull --external --table <name>` again and confirm the change.
3. Run `clickbox schema diff` before you generate anything. If the recorded definition has `�` where the server has a byte such as `\xFF`, the server is right and the record is wrong. This is the case after `migrate adopt`. Run `clickbox schema accept`, which corrects the record and leaves the table as it is. **Do not run `schema restore` here.** It would write the wrong character to the server.
4. If `schema accept` refuses, because the difference is in a constraint, an `ENUM` name, a computed column or a key column, record a new starting point. Move `migrations/` and `schema/` to another place, set a new `journal` table in `clickbox.config.ts`, and run `clickbox migrate adopt`, then `clickbox migrate adopt --apply` on each database.
5. A table that a migration created has the wrong character on the server too, so `schema diff` does not report it. Run `clickbox migrate generate fix_bytes`. It writes a migration that corrects the definition, which you review and apply like any other. It refuses what it cannot change in an existing table: `ENUM` names, constraints, `ALIAS` and other computed columns, defaults that are more than a plain string, and defaults of key columns. For those, write the `ALTER TABLE` yourself if ClickHouse accepts it, or create a replacement table and copy the rows with a backfill.

None of these steps changes rows that already stored the wrong default. Find them with the bytes of `�`, for example `SELECT * FROM events WHERE position(name, '\xEF\xBF\xBD') > 0`, and correct them yourself. Rows in which someone stored a real `�` match as well.
