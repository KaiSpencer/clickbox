---
"clickbox-cli": minor
---

Migrations can now contain `ALTER TABLE … MATERIALIZE PROJECTION`, which builds a projection for the rows that are already stored, and `CLEAR PROJECTION`, which deletes its stored data. `MATERIALIZE PROJECTION` always needs approval, and `migrate plan` says how much it reads and that it needs disk space. If the connection drops, `migrate apply` watches the mutation until it is done and never sends the statement again. `migrate resolve` tells finished, running, failing and killed mutations apart.

If a projection name was used before, clear the projection in the same migration, right after you add it. This deletes old files that the new projection could read, and `migrate plan` then leaves out its note about them.
