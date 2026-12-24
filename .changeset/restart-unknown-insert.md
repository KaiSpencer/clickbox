---
"clickbox-cli": minor
---

`rebuild restart` now also works after an insert whose outcome is unknown, for example because the connection was lost and the query log has no record of it. Before, such a rebuild could not go on, and later migrations waited for it.

Each insert of a copy now carries a condition that lets it write only to the table that the copy began with. If it still arrives after the restart, it fails and writes nothing to the new copy. `restart` says that the outcome is unknown before it asks for approval, and never sends the insert again.

Inserts that an earlier version of Clickbox sent do not have this condition. If the outcome of one is unknown, `restart` still refuses until `rebuild resolve` has found it in the query log. A copy that an earlier version has started can continue.

After a restart with an unknown insert, use this version or a later one for the rest of the rebuild. Earlier versions see the open insert and refuse to copy or swap the tables.
