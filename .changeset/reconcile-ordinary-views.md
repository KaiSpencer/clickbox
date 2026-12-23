---
"clickbox-cli": minor
---

`schema accept`, `schema restore` and `schema push` now handle ordinary views. `accept` records a changed view in a migration without touching it. `restore` and `push` drop the view and create it again, and never use `CREATE OR REPLACE VIEW`, which could delete a table with the same name.

`restore` and `push` now check each object right before they change or drop it, and stop if it is not the one from the preview. If the response to a statement is lost, the message gives its query ID and says how to find out whether it ran.
