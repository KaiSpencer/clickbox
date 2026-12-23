---
"clickbox-cli": minor
---

Support `CREATE DICTIONARY` and `DROP DICTIONARY` in hand-written migrations, for tables that Clickbox manages and for PostgreSQL, MySQL and HTTP sources with a named collection. Clickbox refuses a definition with a password, an address or an option that it does not know, and keeps the statement out of errors, `--json` and the migration history. It also hides the definition of a live dictionary that it would refuse.

Clickbox refuses changes to a table that would break a dictionary that reads it, and stops before a dictionary is dropped while a default or a view still uses it. It does not check dictionaries that no migration created. `migrate plan` lists them, and `--confirm` approves that list. `schema/`, `migrate generate`, `migrate adopt` and `dictGet` do not support dictionaries yet.
