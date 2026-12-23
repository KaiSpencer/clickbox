---
"clickbox-cli": minor
---

Migrations can now contain `ALTER TABLE … MATERIALIZE PROJECTION`, which builds a projection for the rows that are already stored. It needs approval, and `migrate plan` says that it can take hours and needs disk space. If nothing else in the run can change the size of the table, it also shows that size. If the connection drops, `migrate apply` watches the mutation until it is done and never sends the statement again. `migrate resolve` tells finished, running, failing and killed mutations apart. On replicated tables, Clickbox waits for the replica that it is connected to.
