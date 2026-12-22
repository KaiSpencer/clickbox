---
"clickbox-cli": minor
---

Accept several changes in one `ALTER TABLE`, such as `ADD COLUMN a String, DROP COLUMN b`. Clickbox sends the statement as written, and approves and records it as a whole. `migrate plan` lists each change under `actions`. Changes that could delete rows depending on their order, or stop halfway, still need a statement of their own.
