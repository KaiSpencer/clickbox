---
"clickbox-cli": patch
---

Fix a migration that stayed blocked after a lost connection. This happened with `ADD INDEX IF NOT EXISTS` for an index that exists, and `DROP INDEX IF EXISTS` for one that does not. Such a statement changes nothing, so `clickbox migrate resolve` could not prove that it ran. Clickbox now records it without sending it.
