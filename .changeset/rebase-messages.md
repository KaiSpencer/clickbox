---
"clickbox-cli": patch
---

`migrate rebase` lists backfills that have started but are not verified, so you can finish them before you apply the migration. When it refuses a migration that writes rows and waits for a backfill, it now names the backfill and links to the steps for moving it by hand.
