---
"clickbox-cli": minor
---

Set, change and remove the TTL of an existing table or column, in hand-written migrations and with `migrate generate`. Setting a TTL deletes what has already expired, so it needs `--allow-destructive` to generate and approval to apply, unless the same migration created the table.
