---
"clickbox-cli": patch
---

Stop writing and sending `[HIDDEN]` in place of a key. ClickHouse shows that text instead of the keys and passwords in a definition, and Clickbox copied it. For a default, a TTL or a view with `HMAC`, the result was valid SQL that **computed with the text `[HIDDEN]` as the key**, without an error. `clickbox-cli` 0.9.0 and earlier can do this.

This could happen with `migrate adopt`, `migrate generate`, `migrate revert`, `rebuild create`, `clickbox dev`, and `schema pull --external`, `accept`, `push` and `restore`. They now stop before they write or send anything, and name the object. `migrate check` and `migrate plan` warn about existing migrations with that text.

To check a project, search `migrations/`, `schema/` and `external/` for `[HIDDEN]`. If you used `schema push`, `schema restore` or `clickbox dev`, also look at the values in the database. [Recover from failures](https://clickbox.dev/docs/recovery#a-key-that-became-hidden) has a query that finds rows with the wrong key, and the steps to correct them.

`clickbox dev` also no longer keeps the old key when you change only the key in `schema/`. It asks for a reset.
