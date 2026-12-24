---
"clickbox-cli": minor
---

Support `CREATE OR REPLACE DICTIONARY` in migrations. `migrate generate` writes it when a dictionary in `schema/` changes, in an order that works for the tables and views that use the dictionary.

Clickbox compares both definitions. It refuses a new one without an attribute that a default or a view uses, or with another type for it, another key or another kind of layout. `migrate plan` warns that the dictionary has to load again, and that stored rows keep the values that were looked up when they were inserted. After a lost answer, Clickbox never sends the statement again, and `migrate resolve` records it only if the target has a new dictionary with the intended definition. Before a replacement that takes something away, and before `DROP DICTIONARY`, Clickbox also stops if somebody has changed a managed table or view since the approval and its new definition names the dictionary.
