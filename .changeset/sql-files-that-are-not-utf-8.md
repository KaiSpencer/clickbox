---
"clickbox-cli": minor
---

`clickbox check` and `clickbox ci` warn about SQL files with a byte that is not UTF-8, with the line and the column. Clickbox reads such a byte as the character `�`, and ClickHouse would store that. `migrate plan` shows the same warning at a pending migration. The exit codes do not change, and every command reads files as before.
