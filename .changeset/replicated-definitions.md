---
"clickbox-cli": minor
---

Read, check and generate definitions of replicated tables. `schema/`, `migrate generate`, `migrate check`, `ci`, `dev`, `migrate adopt` and `schema pull --external` now accept `ReplicatedMergeTree` and its five variants without Keeper arguments. Clickbox still cannot apply migrations with these tables: `migrate plan` and every command that writes refuse them, and say so.
