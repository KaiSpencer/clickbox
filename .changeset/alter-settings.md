---
"clickbox-cli": minor
---

Change and reset the settings of an existing table, in hand-written migrations and with `migrate generate`. `schema accept` can record changed settings, and `schema restore` can undo them. Limiting a `Memory` table deletes its oldest rows, so that needs `--allow-destructive` to generate and approval to apply. `migrate generate` can also rename a column if a TTL uses a field of it.
