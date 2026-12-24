---
"clickbox-cli": minor
---

Support `CREATE OR REPLACE DICTIONARY` in migrations. `migrate generate` writes it when a dictionary in `schema/` changes, in an order that works for the tables and views that use the dictionary.

Clickbox compares both definitions. It refuses a new one without an attribute that a default or a view uses, or with another type for it, another key or another kind of layout. `migrate plan` warns that the dictionary has to load again, and that stored rows keep the values that were looked up when they were inserted. After a lost answer, Clickbox never sends the statement again, and `migrate resolve` records it only if the target has a new dictionary with the intended definition. If the new definition takes something away, Clickbox also stops right before the statement if somebody has changed a managed view or default that uses the dictionary since the approval.
