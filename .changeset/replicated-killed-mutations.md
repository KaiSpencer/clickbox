---
"clickbox-cli": minor
---

Notice a stopped change of a replicated table. If somebody runs `KILL MUTATION` while `DROP COLUMN`, `RENAME COLUMN`, `DROP INDEX`, `DROP PROJECTION` or a new `TTL` still changes stored parts, `migrate apply` and `migrate resolve` no longer report the statement as done, because a replica can still have the old parts. The attempt stays open, and the recovery guide says how to check and repair each replica. After that, `migrate resolve <attempt-id> --repaired` records the statement without sending it again. `migrate status` shows that a person confirmed it.
