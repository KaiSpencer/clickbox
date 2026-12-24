---
"clickbox-cli": patch
---

Stop writing and sending `[HIDDEN]` in place of a key. ClickHouse shows that text instead of the keys and passwords in a definition, and Clickbox copied it. For a default, a TTL or a view with `HMAC`, the result was valid SQL that **computed with the text `[HIDDEN]` as the key**, without an error.

In 0.9.0 this happened with `migrate adopt`, `migrate generate`, `migrate revert`, `schema accept`, `schema push`, `schema restore`, `schema pull --external`, and changes to an existing database in `clickbox dev`. `migrate adopt` in 0.8.0 did it too. These commands, and `rebuild create`, now stop before they write or send anything, and name the object. `migrate check` and `migrate plan` warn about existing migrations with that text.

**Check your project:** search `migrations/`, `schema/` and `external/` for `[HIDDEN]`. If you used `schema push` or `schema restore`, also look at the values in the database. If a migration with the text was not applied yet, write the right key into it. If it was, the objects use the wrong key and rows written since then have wrong values. Correcting the definition does not correct those rows. [Recover from failures](https://clickbox.dev/docs/recovery#a-key-that-became-hidden) has the steps.

`clickbox dev` also no longer keeps the old key when you change only the key in `schema/`. It asks for a reset. When it prints a statement, it shows `'…'` instead of each quoted value, because the value can be a key.
